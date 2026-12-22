// =====================================================================
// Empréstimos / Doações / Permutas
// Gerencia a tabela `loans` (com `loan_items`).
// Permite criar novos registros e gerar PDF para impressao.
// Categorias: emprestimo | doacao | permuta | troca_validade
// =====================================================================

import { useState, useEffect, useRef } from 'react'
import { dataBR, lerQuantidade } from '@/lib/utils/seguro'
import { useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  AlertCircle,
  Loader2,
  Handshake,
  Plus,
  X,
  Printer,
  Search,
  Trash2,
  Pencil,
  Undo2,
} from 'lucide-react'
import { useAuth } from '@/contexts/auth'
import { useModule } from '@/contexts/module'
import { warehouseDispatchService } from '@/lib/services/warehouse-dispatch'
import { useTheme } from '@/contexts/theme'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { getErrorMessage } from '@/lib/utils/error-messages'

// ---------- Tipos ----------

type LoanCategory = 'emprestimo' | 'doacao' | 'permuta' | 'troca_validade' | 'consignacao'

const CATEGORY_LABEL: Record<LoanCategory, string> = {
  emprestimo: 'Empréstimo',
  doacao: 'Doação',
  permuta: 'Permuta',
  troca_validade: 'Troca de Validade',
  // Só farmácia (11/12/2026): o fornecedor manda, entra na CAF com o lote marcado CONSIGNADO.
  consignacao: 'Consignação',
}

interface LoanItem {
  id?: string
  loan_id?: string
  // 'recebendo' = o que chega em troca na permuta da farmácia (entra na CAF). 11/12/2026.
  direcao?: 'enviando' | 'recebendo'
  item_id: string | null
  item_nome: string
  batch_number: string
  expiry_date: string
  quantity: number
  valor_unit: number | null
  valor_total: number | null
}

interface Loan {
  id: string
  loan_number: number
  destino: string
  categoria: LoanCategory
  status: 'pending' | 'closed' | 'cancelled'
  modulo?: 'farmacia' | 'almoxarifado'
  saida_id?: string | null
  observacao: string | null
  contrapartida?: string | null
  entrada_rodada?: string | null
  devolucao_rodada?: string | null
  devolvido_em?: string | null
  created_by: string | null
  created_at: string
  loan_items: LoanItem[]
}

interface PharmacyItemRow {
  id: string
  code: string | null
  name: string
  unit: string
  price: number | null
  saldo?: number
}

// ---------- Helpers ----------

// 'YYYY-MM-DD' (validade) sem passar por new Date(): em UTC-3 mostrava o dia anterior.
const fmtDate = (iso: string) => /^\d{4}-\d{2}-\d{2}$/.test(iso) ? dataBR(iso) :
  new Date(iso).toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })

const fmtCurrency = (v: number | null) =>
  v != null
    ? v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
    : '—'

// ---------- Componente principal ----------

export function EmprestimosAbertos() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const { mode } = useTheme()

  const txt = mode === 'dark' ? '#fff' : '#0d2e1c'
  const txtSec =
    mode === 'dark' ? 'rgba(255,255,255,0.7)' : 'rgba(13,46,28,0.65)'
  const txtMut =
    mode === 'dark' ? 'rgba(255,255,255,0.45)' : 'rgba(13,46,28,0.45)'

  const glass: React.CSSProperties = {
    background:
      mode === 'dark' ? 'rgba(10,15,20,0.55)' : 'rgba(255,255,255,0.65)',
    backdropFilter: 'blur(30px)',
    WebkitBackdropFilter: 'blur(30px)',
    border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.5)'}`,
    borderRadius: 16,
  }

  const inputStyle: React.CSSProperties = {
    background:
      mode === 'dark' ? 'rgba(0,0,0,0.3)' : 'rgba(255,255,255,0.7)',
    border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)'}`,
    borderRadius: 10,
    padding: '9px 13px',
    fontSize: 14,
    color: txt,
    outline: 'none',
    width: '100%',
  }

  const labelStyle: React.CSSProperties = {
    color: txtSec,
    fontSize: 12,
    fontWeight: 600,
    marginBottom: 4,
    display: 'block',
  }

  // ---------- Estado principal ----------
  const [loans, setLoans] = useState<Loan[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // ---------- Modal ----------
  const [showModal, setShowModal] = useState(false)
  const [saving, setSaving] = useState(false)
  const salvandoRef = useRef(false)
  const [formError, setFormError] = useState('')

  const [destino, setDestino] = useState('')
  const [categoria, setCategoria] = useState<LoanCategory>('emprestimo')
  const [observacao, setObservacao] = useState('')
  // Permuta/troca: o que vem em troca (bloco "Por:" do termo). Rafaela, 09/10.
  const [contrapartida, setContrapartida] = useState('')

  const emptyItem = (): LoanItem => ({
    item_id: null,
    item_nome: '',
    batch_number: '',
    expiry_date: '',
    quantity: 1,
    valor_unit: null,
    valor_total: null,
  })
  const [formItems, setFormItems] = useState<LoanItem[]>([emptyItem()])
  const [itemSearches, setItemSearches] = useState<Record<number, string>>({})
  const [showDropdowns, setShowDropdowns] = useState<Record<number, boolean>>({})
  // Permuta da farmácia: o que chega em troca, com os mesmos campos do que sai.
  // Ao salvar, entra no estoque da CAF (11/12/2026).
  const [recebidos, setRecebidos] = useState<LoanItem[]>([])
  const [recSearches, setRecSearches] = useState<Record<number, string>>({})
  const [recDropdowns, setRecDropdowns] = useState<Record<number, boolean>>({})
  // Registro em edição (só farmácia). null = novo.
  const [editando, setEditando] = useState<Loan | null>(null)

  // Itens do catálogo do módulo ativo para busca (farmácia ou almoxarifado).
  // 09/10/2026: no almox a tela só achava itens da farmácia (Rafaela).
  const { activeModule, homeModule, activeStock } = useModule()
  // Módulo ativo; sem ele (path neutro antes de escolher), o módulo do setor.
  const modulo: 'farmacia' | 'almoxarifado' =
    (activeModule ?? homeModule) === 'almoxarifado' ? 'almoxarifado' : 'farmacia'
  const [pharmacyItems, setPharmacyItems] = useState<PharmacyItemRow[]>([])
  const isFarmacia = modulo === 'farmacia'
  // Itens que CHEGAM: permuta (o que vem em troca) e consignação (o que o
  // fornecedor deixa). Na consignação nada sai, então não há bloco Enviando.
  const recebeNaPermuta = isFarmacia && (categoria === 'permuta' || categoria === 'consignacao')
  const soRecebe = isFarmacia && categoria === 'consignacao'

  // Loan selecionado para impressao
  const [printLoan, setPrintLoan] = useState<Loan | null>(null)

  // ---------- Carga de dados ----------

  const loadLoans = async () => {
    setLoading(true)
    try {
      const { data, error: err } = await supabase
        .from('loans')
        .select(
          `id, loan_number, destino, categoria, status, observacao, contrapartida, created_by, created_at, modulo, saida_id, entrada_rodada, devolucao_rodada, devolvido_em,
           loan_items ( id, loan_id, direcao, item_id, item_nome, batch_number, expiry_date, quantity, valor_unit, valor_total )`
        )
        .eq('modulo', modulo)
        .order('created_at', { ascending: false })
        .limit(100)
      if (err) throw err
      setLoans((data || []) as Loan[])
    } catch (e: any) {
      setError(getErrorMessage(e))
    } finally {
      setLoading(false)
    }
  }

  const loadPharmacyItems = async () => {
    if (modulo === 'almoxarifado') {
      // Valor = última compra; nunca comprado = valor referencial.
      const { data } = await supabase
        .from('warehouse_items')
        .select('id, code, name, unit, price, last_purchase_price, reference_price, current_stock')
        .eq('is_active', true)
        .order('name')
        .limit(3000)
      setPharmacyItems(((data || []) as any[]).map((w) => ({
        id: w.id, code: w.code, name: w.name, unit: w.unit,
        price: Number(w.last_purchase_price) || Number(w.reference_price) || Number(w.price) || null,
        saldo: w.current_stock ?? 0,
      })))
      return
    }
    const { data } = await supabase
      .from('pharmacy_items')
      .select('id, code, name, unit, price')
      .eq('is_active', true)
      .order('name')
      .limit(2000)
    setPharmacyItems((data || []) as PharmacyItemRow[])
  }

  useEffect(() => {
    loadLoans()
    loadPharmacyItems()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modulo])

  // ---------- Modal helpers ----------

  // Rascunho (Rafaela 29/10: perdeu um empréstimo com muitos itens quando o
  // modal fechou). Tudo que é digitado fica guardado no navegador e volta ao
  // abrir de novo, mesmo depois de recarregar a página.
  const chaveRascunho = `sgi:rascunho-emprestimo:${modulo}`
  const temConteudo = destino.trim() !== '' || formItems.some((fi) => fi.item_nome.trim() !== '')

  // Rascunho só do registro novo; a edição parte sempre do que está gravado.
  useEffect(() => {
    if (!showModal || editando) return
    try {
      if (temConteudo) {
        localStorage.setItem(chaveRascunho, JSON.stringify({ destino, categoria, observacao, contrapartida, formItems, itemSearches, recebidos, recSearches }))
      }
    } catch { /* sem armazenamento: segue sem rascunho */ }
  }, [showModal, editando, temConteudo, chaveRascunho, destino, categoria, observacao, contrapartida, formItems, itemSearches, recebidos, recSearches])

  const limparRascunho = () => {
    try { localStorage.removeItem(chaveRascunho) } catch { /* ignora */ }
  }

  const openModal = () => {
    let r: any = null
    try { r = JSON.parse(localStorage.getItem(chaveRascunho) ?? 'null') } catch { r = null }
    const ok = r && Array.isArray(r.formItems) && r.formItems.length > 0
    setDestino(ok ? r.destino ?? '' : '')
    setCategoria(ok ? r.categoria ?? 'emprestimo' : 'emprestimo')
    setObservacao(ok ? r.observacao ?? '' : '')
    setContrapartida(ok ? r.contrapartida ?? '' : '')
    setFormItems(ok ? r.formItems : [emptyItem()])
    setItemSearches(ok ? r.itemSearches ?? {} : {})
    setShowDropdowns({})
    setRecebidos(ok && Array.isArray(r.recebidos) ? r.recebidos : [])
    setRecSearches(ok ? r.recSearches ?? {} : {})
    setRecDropdowns({})
    setEditando(null)
    setFormError('')
    setShowModal(true)
  }

  // Editar (farmácia, 11/12/2026): abre o modal com o que está gravado.
  const abrirEdicao = (loan: Loan) => {
    const itens = loan.loan_items ?? []
    const env = itens.filter((li) => li.direcao !== 'recebendo')
    const rec = itens.filter((li) => li.direcao === 'recebendo')
    const paraForm = (li: LoanItem): LoanItem => ({
      item_id: li.item_id,
      item_nome: li.item_nome ?? '',
      batch_number: li.batch_number ?? '',
      expiry_date: li.expiry_date ?? '',
      quantity: Number(li.quantity) || 0,
      valor_unit: li.valor_unit != null ? Number(li.valor_unit) : null,
      valor_total: li.valor_total != null ? Number(li.valor_total) : null,
    })
    setEditando(loan)
    setDestino(loan.destino)
    setCategoria(loan.categoria)
    setObservacao(loan.observacao ?? '')
    setContrapartida(loan.contrapartida ?? '')
    const envForm = env.length ? env.map(paraForm) : [emptyItem()]
    setFormItems(envForm)
    setItemSearches(Object.fromEntries(envForm.map((fi, i) => [i, fi.item_nome])))
    setShowDropdowns({})
    const recForm = rec.map(paraForm)
    setRecebidos(recForm)
    setRecSearches(Object.fromEntries(recForm.map((fi, i) => [i, fi.item_nome])))
    setRecDropdowns({})
    setFormError('')
    setShowModal(true)
  }

  // Fechar só pelo X/Cancelar, e com confirmação se já tem algo preenchido.
  const fecharModal = () => {
    const msg = editando ? 'Descartar as alterações deste registro?' : 'Descartar o que foi preenchido neste empréstimo?'
    if (temConteudo && !window.confirm(msg)) return
    if (!editando) limparRascunho()
    setEditando(null)
    setShowModal(false)
  }

  const updateFormItem = (idx: number, patch: Partial<LoanItem>) => {
    setFormItems((prev) => {
      const next = [...prev]
      next[idx] = { ...next[idx], ...patch }
      if (patch.quantity !== undefined || patch.valor_unit !== undefined) {
        const item = next[idx]
        const vu = item.valor_unit
        next[idx].valor_total = vu != null ? item.quantity * vu : null
      }
      return next
    })
  }

  const selectPharmacyItem = (idx: number, pi: PharmacyItemRow) => {
    const qty = formItems[idx]?.quantity ?? 1
    updateFormItem(idx, {
      item_id: pi.id,
      item_nome: pi.name,
      valor_unit: pi.price ?? null,
      valor_total: pi.price != null ? qty * pi.price : null,
    })
    setItemSearches((m) => ({ ...m, [idx]: pi.name }))
    setShowDropdowns((m) => ({ ...m, [idx]: false }))
    void preencherLote(idx, pi.id)
  }

  // Itens que chegam na permuta (farmácia). Lote e validade são os do
  // material recebido, digitados: não puxa lote do estoque como no envio.
  const updateRecebido = (idx: number, patch: Partial<LoanItem>) => {
    setRecebidos((prev) => {
      const next = [...prev]
      next[idx] = { ...next[idx], ...patch }
      if (patch.quantity !== undefined || patch.valor_unit !== undefined) {
        const vu = next[idx].valor_unit
        next[idx].valor_total = vu != null ? next[idx].quantity * vu : null
      }
      return next
    })
  }

  const selectRecebido = (idx: number, pi: PharmacyItemRow) => {
    const qty = recebidos[idx]?.quantity ?? 1
    updateRecebido(idx, {
      item_id: pi.id,
      item_nome: pi.name,
      valor_unit: pi.price ?? null,
      valor_total: pi.price != null ? qty * pi.price : null,
    })
    setRecSearches((m) => ({ ...m, [idx]: pi.name }))
    setRecDropdowns((m) => ({ ...m, [idx]: false }))
  }

  const removerRecebido = (idx: number) => {
    const reindex = <T,>(m: Record<number, T>) =>
      Object.fromEntries(
        Object.entries(m)
          .filter(([k]) => Number(k) !== idx)
          .map(([k, v]) => [Number(k) > idx ? Number(k) - 1 : Number(k), v])
      ) as Record<number, T>
    setRecebidos((prev) => prev.filter((_, i) => i !== idx))
    setRecSearches((m) => reindex(m))
    setRecDropdowns((m) => reindex(m))
  }

  // Lote e validade automáticos (Rafaela, 09/10): o lote com saldo que vence
  // primeiro no estoque de onde sai (ALMOX ou o estoque do topo na farmácia).
  const preencherLote = async (idx: number, itemId: string) => {
    const code = modulo === 'almoxarifado' ? 'ALMOX' : (activeStock?.code ?? 'CAF')
    const { data: loc } = await supabase.from('stock_locations').select('id').eq('code', code).maybeSingle()
    if (!loc?.id) return
    const { data: lote } = await supabase
      .from('expiry_tracking')
      .select('batch_number, expiry_date')
      .eq('item_id', itemId).eq('location_id', loc.id).gt('current_quantity', 0)
      .order('expiry_date', { ascending: true, nullsFirst: false })
      .limit(1).maybeSingle()
    if (!lote) return
    updateFormItem(idx, {
      batch_number: lote.batch_number && lote.batch_number !== 'SEMLOTE' ? lote.batch_number : '',
      expiry_date: lote.expiry_date ?? '',
    })
  }

  const filteredItems = (search: string) => {
    if (!search.trim()) return pharmacyItems.slice(0, 20)
    const q = search.toLowerCase()
    return pharmacyItems
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.code ?? '').toLowerCase().includes(q)
      )
      .slice(0, 20)
  }

  // ---------- Salvar ----------

  const handleSave = async () => {
    if (salvandoRef.current) return
    setFormError('')
    if (!destino.trim()) {
      setFormError('Destino obrigatório.')
      return
    }
    if (!soRecebe && formItems.length === 0) {
      setFormError('Adicione pelo menos um item.')
      return
    }
    for (const [i, fi] of (soRecebe ? [] : formItems).entries()) {
      if (!fi.item_nome.trim()) {
        setFormError(`Item ${i + 1}: nome obrigatório.`)
        return
      }
      if (fi.quantity <= 0) {
        setFormError(`Item ${i + 1}: quantidade inválida.`)
        return
      }
    }

    // Almox e farmácia: o que sai dá baixa no estoque, então precisa ser do cadastro.
    if (!soRecebe) {
      const semItem = formItems.findIndex((fi) => !fi.item_id)
      if (semItem >= 0) {
        setFormError(`Item ${semItem + 1}: escolha o produto na lista (precisa ser do cadastro para dar saída no estoque).`)
        return
      }
    }

    // Farmácia: grava (novo ou edição) numa transação no banco. Na permuta, o
    // que chega entra na CAF com lote e validade; editar refaz essa entrada só
    // se os recebidos mudaram; dá erro claro se parte já saiu da CAF.
    if (isFarmacia) {
      if (recebeNaPermuta) {
        if (recebidos.length === 0) {
          setFormError(soRecebe
            ? 'Consignação: adicione os itens consignados (botão "Adicionar item recebido").'
            : 'Permuta: adicione o que está chegando em troca (botão "Adicionar item recebido").')
          return
        }
        for (const [i, r] of recebidos.entries()) {
          const nome = r.item_nome.trim() || `recebido ${i + 1}`
          if (!r.item_id) { setFormError(`Recebido ${i + 1}: escolha o medicamento na lista (precisa ser do cadastro para entrar na CAF).`); return }
          if (!r.quantity || r.quantity <= 0) { setFormError(`Recebido "${nome}": quantidade inválida.`); return }
          if (!r.batch_number.trim()) { setFormError(`Recebido "${nome}": informe o lote.`); return }
          if (!r.expiry_date) { setFormError(`Recebido "${nome}": informe a validade.`); return }
        }
      }
      salvandoRef.current = true
      setSaving(true)
      try {
        const linha = (fi: LoanItem) => ({
          item_id: fi.item_id,
          item_nome: fi.item_nome.trim(),
          batch_number: fi.batch_number.trim() || null,
          expiry_date: fi.expiry_date || null,
          quantity: fi.quantity,
          valor_unit: fi.valor_unit,
          valor_total: fi.valor_total,
        })
        const { data, error: rpcErr } = await supabase.rpc('emprestimo_farmacia_salvar', {
          p_loan_id: editando?.id ?? null,
          p_dados: {
            destino: destino.trim(),
            categoria,
            // estoque de onde sai (o mesmo de onde o lote foi preenchido)
            estoque: activeStock?.code ?? 'CAF',
            observacao: observacao.trim() || null,
            contrapartida: categoria === 'troca_validade' ? contrapartida.trim() || null : null,
            itens: soRecebe ? [] : formItems.map(linha),
            recebidos: recebeNaPermuta ? recebidos.map(linha) : [],
          },
        })
        if (rpcErr) throw rpcErr
        const loanId = (data as { id: string }).id
        if (!editando) limparRascunho()
        setEditando(null)
        setShowModal(false)
        await loadLoans()
        if (!editando) {
          const { data: novo } = await supabase
            .from('loans')
            .select(`id, loan_number, destino, categoria, status, observacao, contrapartida, created_by, created_at, modulo, saida_id, entrada_rodada, devolucao_rodada, devolvido_em,
                     loan_items ( id, loan_id, direcao, item_id, item_nome, batch_number, expiry_date, quantity, valor_unit, valor_total )`)
            .eq('id', loanId)
            .maybeSingle()
          if (novo) handlePrint(novo as Loan)
        }
      } catch (e: any) {
        setFormError(getErrorMessage(e))
      } finally {
        salvandoRef.current = false
        setSaving(false)
      }
      return
    }

    salvandoRef.current = true
    setSaving(true)
    try {
      const { data: loanData, error: loanErr } = await supabase
        .from('loans')
        .insert({
          destino: destino.trim(),
          categoria,
          status: categoria === 'doacao' ? 'closed' : 'pending',
          observacao: observacao.trim() || null,
          contrapartida: (categoria === 'permuta' || categoria === 'troca_validade') ? (contrapartida.trim() || null) : null,
          created_by: user?.id ?? null,
          modulo,
        })
        .select('id')
        .single()
      if (loanErr) throw loanErr

      const loanId = loanData.id
      const itemsPayload = formItems.map((fi) => ({
        loan_id: loanId,
        item_id: fi.item_id,
        item_nome: fi.item_nome.trim(),
        batch_number: fi.batch_number.trim() || null,
        expiry_date: fi.expiry_date || null,
        quantity: fi.quantity,
        valor_unit: categoria === 'troca_validade' ? null : fi.valor_unit,
        valor_total: categoria === 'troca_validade' ? null : fi.valor_total,
      }))

      const { error: itemsErr } = await supabase
        .from('loan_items')
        .insert(itemsPayload)
      if (itemsErr) {
        await supabase.from('loans').delete().eq('id', loanId)
        throw itemsErr
      }

      // Almoxarifado: só depois do registro gravado dá a saída no estoque
      // (recusa se não houver saldo). Se a saída falhar, o registro é apagado.
      if (modulo === 'almoxarifado') {
        const tipo = categoria === 'troca_validade' ? 'outro' : categoria
        try {
          const saida = await warehouseDispatchService.create({
            items: formItems.map((fi) => ({ item_id: fi.item_id as string, quantity: fi.quantity })),
            destination_department_text: destino.trim(),
            dispatch_type: tipo as any,
            notes: `${CATEGORY_LABEL[categoria] ?? categoria} para ${destino.trim()}${observacao.trim() ? ' · ' + observacao.trim() : ''}`,
          } as any, crypto.randomUUID())
          await supabase.from('loans').update({ saida_id: saida.id }).eq('id', loanId)
        } catch (e) {
          await supabase.from('loans').delete().eq('id', loanId)
          throw e
        }
      }

      limparRascunho()
      setShowModal(false)
      await loadLoans()
      // Já abre o formulário pronto para imprimir/assinar.
      const { data: novo } = await supabase
        .from('loans')
        .select(`id, loan_number, destino, categoria, status, observacao, contrapartida, created_by, created_at, modulo, saida_id,
                 loan_items ( id, loan_id, item_id, item_nome, batch_number, expiry_date, quantity, valor_unit, valor_total )`)
        .eq('id', loanId)
        .maybeSingle()
      if (novo) handlePrint(novo as Loan)
    } catch (e: any) {
      setFormError(getErrorMessage(e))
    } finally {
      salvandoRef.current = false
      setSaving(false)
    }
  }

  // ---------- Devolução de empréstimo (farmácia, 22/12/2026) ----------
  // Um passo só: o que voltou entra na CAF (Pagamento de empréstimo) e o
  // registro fica Encerrado. Rebeca perguntou como registrar o nº 62.
  type DevLinha = { item_id: string | null; item_nome: string; quantity: number; batch_number: string; expiry_date: string; unit_price: number | null }
  const [devLoan, setDevLoan] = useState<Loan | null>(null)
  const [devLinhas, setDevLinhas] = useState<DevLinha[]>([])
  const [devErro, setDevErro] = useState('')
  const [devAviso, setDevAviso] = useState('')
  const [devSalvando, setDevSalvando] = useState(false)

  const abrirDevolucao = async (loan: Loan) => {
    const enviados = (loan.loan_items ?? []).filter((li) => li.direcao !== 'recebendo')
    setDevLinhas(enviados.map((li) => ({
      item_id: li.item_id, item_nome: li.item_nome, quantity: li.quantity,
      batch_number: '', expiry_date: '', unit_price: li.valor_unit,
    })))
    setDevErro('')
    setDevAviso('')
    setDevLoan(loan)
    // Já deram entrada pela Nova Entrada? Evita entrar em dobro.
    const ids = enviados.map((li) => li.item_id).filter(Boolean) as string[]
    if (ids.length) {
      const { data } = await supabase
        .from('stock_entries')
        .select('item_id, quantity, created_at, supplier_name')
        .in('item_id', ids)
        .eq('acquisition_type', 'Pagamento de empréstimo')
        .is('anulada_em', null)
        .gte('created_at', loan.created_at)
      if (data && data.length) {
        const nomes = data.map((e: any) => {
          const n = enviados.find((li) => li.item_id === e.item_id)?.item_nome ?? 'item'
          return `${n}: ${e.quantity} em ${new Date(e.created_at).toLocaleDateString('pt-BR')}${e.supplier_name ? ` (${e.supplier_name})` : ''}`
        })
        setDevAviso(`Já tem entrada de Pagamento de empréstimo depois deste registro: ${nomes.join('; ')}. Se for esta devolução, não registre de novo: use só "Encerrar (retorno recebido)".`)
      }
    }
  }

  const salvarDevolucao = async () => {
    if (!devLoan) return
    const linhas = devLinhas.filter((l) => l.quantity > 0)
    if (!linhas.length) { setDevErro('Informe a quantidade que voltou.'); return }
    const falta = linhas.find((l) => !l.item_id || !l.batch_number.trim() || !l.expiry_date)
    if (falta) { setDevErro(`"${falta.item_nome}": informe lote e validade.`); return }
    setDevSalvando(true)
    setDevErro('')
    const { error: err } = await supabase.rpc('emprestimo_farmacia_devolucao', {
      p_loan_id: devLoan.id,
      p_itens: linhas.map((l) => ({
        item_id: l.item_id, quantity: l.quantity, batch_number: l.batch_number.trim(),
        expiry_date: l.expiry_date, unit_price: l.unit_price,
      })),
    })
    setDevSalvando(false)
    if (err) { setDevErro(getErrorMessage(err)); return }
    setDevLoan(null)
    await loadLoans()
  }

  // ---------- Impressao ----------

  // Encerra o empréstimo/permuta quando o retorno chega (09/10: todos ficavam
  // "Pendente" para sempre). Doação já nasce encerrada.
  const encerrar = async (loan: Loan) => {
    if (!window.confirm(`Encerrar o nº ${loan.loan_number} (${loan.destino})? Use quando o retorno já foi recebido.`)) return
    const { error: err } = await supabase.from('loans').update({ status: 'closed' }).eq('id', loan.id)
    if (err) { setError(getErrorMessage(err)); return }
    await loadLoans()
  }

  // Estorno do almox (Rafaela 14/10): desfaz a saida do estoque pelo estorno
  // de saida direta que ja existe (devolve so o que baixou, uma vez, com
  // motivo e movimento registrado) e marca o registro como cancelado.
  // So gestor/admin (a RPC confere de novo). Farmacia nao muda.
  const podeEstornar = ['administrador', 'admin', 'gestor', 'manager'].includes(user?.role ?? '')
  const estornar = async (loan: Loan) => {
    if (loan.modulo !== 'almoxarifado' || !podeEstornar) return
    const motivo = window.prompt(`Estornar o nº ${loan.loan_number} (${loan.destino})? Os itens voltam para o estoque.

Motivo do estorno:`)
    if (motivo === null) return
    if (motivo.trim().length < 3) { setError('Informe o motivo do estorno (mínimo 3 caracteres).'); return }
    try {
      if (loan.saida_id) {
        try {
          await warehouseDispatchService.cancel(loan.saida_id, `Estorno do nº ${loan.loan_number}: ${motivo.trim()}`)
        } catch (e: any) {
          // Saida ja estornada antes (pela tela de saidas): so falta o registro.
          if (!String(e?.message ?? '').includes('ja foi estornada')) throw e
        }
      }
      const obs = [loan.observacao, `Estornado: ${motivo.trim()}`].filter(Boolean).join(' · ')
      const { error: err } = await supabase.from('loans').update({ status: 'cancelled', observacao: obs }).eq('id', loan.id)
      if (err) throw err
      await loadLoans()
    } catch (e: any) {
      setError(getErrorMessage(e))
    }
  }

  // Excluir (farmácia, 11/12/2026): só gestor/admin (o banco confere de novo).
  // Se a permuta deu entrada na CAF, essa entrada é anulada junto; se parte do
  // material já saiu da CAF, o banco recusa e explica.
  const excluir = async (loan: Loan) => {
    if (loan.modulo !== 'farmacia' || !podeEstornar) return
    const recebeu = (loan.loan_items ?? []).some((li) => li.direcao === 'recebendo') && !!loan.entrada_rodada
    const motivo = window.prompt(
      `Excluir o nº ${loan.loan_number} (${loan.destino})?` +
      (recebeu ? '\nO que entrou na CAF por esta permuta sai do estoque.' : '') +
      '\n\nMotivo da exclusão:'
    )
    if (motivo === null) return
    if (motivo.trim().length < 3) { setError('Informe o motivo da exclusão (mínimo 3 caracteres).'); return }
    try {
      setError('')
      const { error: err } = await supabase.rpc('emprestimo_farmacia_excluir', { p_loan_id: loan.id, p_motivo: motivo.trim() })
      if (err) throw err
      await loadLoans()
    } catch (e: any) {
      setError(getErrorMessage(e))
    }
  }

  const handlePrint = (loan: Loan) => {
    setPrintLoan(loan)
    setTimeout(() => window.print(), 200)
  }

  // ---------- Badges ----------

  const statusBadge = (status: Loan['status']) => {
    const map: Record<string, { label: string; color: string }> = {
      pending: { label: 'Aguardando retorno', color: '#f59e0b' },
      closed: { label: 'Encerrado', color: '#10b981' },
      cancelled: { label: 'Cancelado', color: '#ef4444' },
    }
    const s = map[status] ?? { label: status, color: txtMut }
    return (
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: s.color,
          background: s.color + '22',
          borderRadius: 6,
          padding: '2px 8px',
          border: `1px solid ${s.color}44`,
        }}
      >
        {s.label}
      </span>
    )
  }

  const catBadge = (cat: LoanCategory) => (
    <span
      style={{
        fontSize: 11,
        color: txtMut,
        background:
          mode === 'dark'
            ? 'rgba(255,255,255,0.08)'
            : 'rgba(0,0,0,0.06)',
        borderRadius: 6,
        padding: '2px 8px',
      }}
    >
      {CATEGORY_LABEL[cat]}
    </span>
  )

  // ---------- Render ----------

  return (
    <>
      {/* Print styles */}
      <style>{`
        @media print {
          .no-print { display: none !important; }
          .print-only { display: block !important; }
        }
        .print-only { display: none; }
      `}</style>

      {/* Documento para impressao (visivel apenas ao imprimir) */}
      {printLoan && (
        <div className="print-only">
          <PrintDocument loan={printLoan} unidades={Object.fromEntries(pharmacyItems.map((i) => [i.id, i.unit]))} autor={user?.full_name ?? ''} />
        </div>
      )}

      {/* Conteudo principal */}
      <div className="max-w-5xl mx-auto space-y-6 no-print">
        {/* Cabecalho */}
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <button
              onClick={() => navigate(-1)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 40,
                height: 40,
                borderRadius: 10,
                cursor: 'pointer',
                background:
                  mode === 'dark'
                    ? 'rgba(255,255,255,0.1)'
                    : 'rgba(0,0,0,0.06)',
                border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'}`,
                color: txt,
              }}
            >
              <ArrowLeft size={18} />
            </button>
            <div>
              <h1
                className="text-2xl font-bold flex items-center gap-2"
                style={{ color: txt }}
              >
                <Handshake size={22} /> Empréstimos / Doações</h1>
              <p className="text-sm" style={{ color: txtSec }}>
                Controle de saídas por empréstimo, doação, permuta e troca de
                validade.
              </p>
            </div>
          </div>

          <Button
            onClick={openModal}
            className="bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-2"
          >
            <Plus size={16} /> Novo Empréstimo
          </Button>
        </div>

        {/* Erro global */}
        {error && (
          <div className="p-4 rounded-xl bg-red-100 border border-red-200 flex items-center gap-2 text-red-800 text-sm">
            <AlertCircle size={16} /> {error}
          </div>
        )}

        {/* Lista */}
        <div className="p-6 space-y-3" style={glass}>
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2
                className="w-6 h-6 animate-spin"
                style={{ color: txtMut }}
              />
            </div>
          ) : loans.length === 0 ? (
            <p className="text-sm text-center py-8" style={{ color: txtMut }}>
              Nenhum empréstimo registrado.
            </p>
          ) : (
            loans.map((loan) => (
              <LoanCard
                key={loan.id}
                loan={loan}
                mode={mode}
                txt={txt}
                txtSec={txtSec}
                txtMut={txtMut}
                statusBadge={statusBadge}
                catBadge={catBadge}
                onPrint={handlePrint}
                onEncerrar={encerrar}
                onDevolucao={loan.modulo === 'farmacia' && loan.categoria === 'emprestimo' && loan.status === 'pending' ? abrirDevolucao : undefined}
                onEstornar={podeEstornar && loan.modulo === 'almoxarifado' && loan.status !== 'cancelled' ? estornar : undefined}
                onEditar={loan.modulo === 'farmacia' && loan.status !== 'cancelled' ? abrirEdicao : undefined}
                onExcluir={podeEstornar && loan.modulo === 'farmacia' ? excluir : undefined}
              />
            ))
          )}
        </div>
      </div>

      {/* Modal Registrar devolução */}
      {devLoan && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto py-8 px-4 no-print"
          style={{ background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(4px)' }}
        >
          <div
            className="w-full max-w-3xl rounded-2xl p-6 space-y-4"
            style={{
              background: mode === 'dark' ? 'rgba(10,18,26,0.97)' : 'rgba(255,255,255,0.98)',
              border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}`,
            }}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold" style={{ color: txt }}>
                Registrar devolução · nº {devLoan.loan_number}
              </h2>
              <button onClick={() => setDevLoan(null)} style={{ color: txtMut, cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>
            <p className="text-sm" style={{ color: txtSec }}>
              {devLoan.destino} devolveu. Informe o que chegou: entra no estoque da CAF como Pagamento de empréstimo e o registro fica Encerrado.
            </p>
            {devAviso && (
              <div className="p-3 rounded-xl bg-amber-100 border border-amber-200 text-amber-900 text-sm flex items-start gap-2">
                <AlertCircle size={15} className="mt-0.5 shrink-0" /> {devAviso}
              </div>
            )}
            {devErro && (
              <div className="p-3 rounded-xl bg-red-100 border border-red-200 text-red-800 text-sm flex items-center gap-2">
                <AlertCircle size={15} /> {devErro}
              </div>
            )}
            <div className="space-y-3">
              {devLinhas.map((l, i) => (
                <div key={i} className="grid grid-cols-1 md:grid-cols-12 gap-2 items-end">
                  <div className="md:col-span-5">
                    <label style={labelStyle}>Medicamento</label>
                    <div style={{ ...inputStyle, opacity: 0.85 }}>{l.item_nome}</div>
                    {!l.item_id && <span className="text-xs text-red-600">Item sem cadastro: dê entrada pela Nova Entrada.</span>}
                  </div>
                  <div className="md:col-span-2">
                    <label style={labelStyle}>Quantidade</label>
                    <input
                      style={inputStyle} type="number" min={0} value={l.quantity}
                      onChange={(e) => setDevLinhas((p) => p.map((x, j) => j === i ? { ...x, quantity: Math.max(0, Math.floor(Number(e.target.value) || 0)) } : x))}
                    />
                  </div>
                  <div className="md:col-span-3">
                    <label style={labelStyle}>Lote *</label>
                    <input
                      style={inputStyle} value={l.batch_number}
                      onChange={(e) => setDevLinhas((p) => p.map((x, j) => j === i ? { ...x, batch_number: e.target.value } : x))}
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label style={labelStyle}>Validade *</label>
                    <input
                      style={inputStyle} type="date" value={l.expiry_date}
                      onChange={(e) => setDevLinhas((p) => p.map((x, j) => j === i ? { ...x, expiry_date: e.target.value } : x))}
                    />
                  </div>
                </div>
              ))}
            </div>
            <p className="text-xs" style={{ color: txtMut }}>
              Se voltou menos, ajuste a quantidade. Item que não voltou: deixe 0.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setDevLoan(null)} disabled={devSalvando}>Cancelar</Button>
              <Button onClick={salvarDevolucao} disabled={devSalvando}>
                {devSalvando ? <Loader2 size={15} className="animate-spin" /> : 'Registrar devolução'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Novo Emprestimo */}
      {showModal && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto py-8 px-4 no-print"
          style={{
            background: 'rgba(0,0,0,0.55)',
            backdropFilter: 'blur(4px)',
          }}
        >
          <div
            className="w-full max-w-3xl rounded-2xl p-6 space-y-5"
            style={{
              background:
                mode === 'dark'
                  ? 'rgba(10,18,26,0.97)'
                  : 'rgba(255,255,255,0.98)',
              border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}`,
            }}
          >
            {/* Header modal */}
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold" style={{ color: txt }}>
                {editando ? `Editar nº ${editando.loan_number}` : 'Novo Empréstimo / Doação'}
              </h2>
              <button
                onClick={fecharModal}
                style={{ color: txtMut, cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            {formError && (
              <div className="p-3 rounded-xl bg-red-100 border border-red-200 text-red-800 text-sm flex items-center gap-2">
                <AlertCircle size={15} /> {formError}
              </div>
            )}

            {/* Campos principais */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="md:col-span-2">
                <label style={labelStyle}>{soRecebe ? 'Fornecedor (quem consigna) *' : 'Destino (instituição) *'}</label>
                <input
                  style={inputStyle}
                  placeholder="Ex: Hospital Municipal de Salvador"
                  value={destino}
                  onChange={(e) => setDestino(e.target.value)}
                />
              </div>
              <div>
                <label style={labelStyle}>Categoria *</label>
                <select
                  style={inputStyle}
                  value={categoria}
                  onChange={(e) =>
                    setCategoria(e.target.value as LoanCategory)
                  }
                >
                  {(Object.keys(CATEGORY_LABEL) as LoanCategory[]).filter((k) => isFarmacia || k !== 'consignacao').map((k) => (
                    <option key={k} value={k}>
                      {CATEGORY_LABEL[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={labelStyle}>Observação</label>
                <input
                  style={inputStyle}
                  placeholder="Opcional"
                  value={observacao}
                  onChange={(e) => setObservacao(e.target.value)}
                />
              </div>
            </div>

            {(categoria === 'troca_validade' || (categoria === 'permuta' && !isFarmacia)) && (
              <div>
                <label style={labelStyle}>Em troca de (o que vamos receber)</label>
                <textarea
                  style={{ ...inputStyle, minHeight: 64, width: '100%' }}
                  placeholder={'Um item por linha. Ex:\nCaixa arquivo\nPilha alcalina AAA'}
                  value={contrapartida}
                  onChange={(e) => setContrapartida(e.target.value)}
                />
              </div>
            )}

            {/* Itens (o que sai). Consignação não tem: só recebe. */}
            <div style={{ display: soRecebe ? 'none' : undefined }}>
              <div className="flex items-center justify-between mb-2">
                <span
                  style={{
                    color: txtSec,
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  {recebeNaPermuta ? 'Enviando (o que sai) *' : 'Itens *'}
                </span>
                <button
                  onClick={() =>
                    setFormItems((prev) => [...prev, emptyItem()])
                  }
                  className="text-emerald-600 hover:text-emerald-500 flex items-center gap-1 text-sm font-medium"
                  style={{ cursor: 'pointer' }}
                >
                  <Plus size={14} /> Adicionar item
                </button>
              </div>

              <div className="space-y-3">
                {formItems.map((fi, idx) => (
                  <FormItemRow
                    key={idx}
                    idx={idx}
                    item={fi}
                    categoria={categoria}
                    mode={mode}
                    txt={txt}
                    txtSec={txtSec}
                    txtMut={txtMut}
                    inputStyle={inputStyle}
                    labelStyle={labelStyle}
                    searchValue={itemSearches[idx] ?? ''}
                    showDropdown={showDropdowns[idx] ?? false}
                    filteredItems={filteredItems}
                    onSearchChange={(v) => {
                      setItemSearches((m) => ({ ...m, [idx]: v }))
                      setShowDropdowns((m) => ({ ...m, [idx]: true }))
                      // só perde o vínculo com o cadastro se o texto mudou (abrir o campo não apaga)
                      if (v !== fi.item_nome) updateFormItem(idx, { item_id: null, item_nome: v })
                    }}
                    onSelectItem={(pi) => selectPharmacyItem(idx, pi)}
                    onCloseDropdown={() =>
                      setShowDropdowns((m) => ({ ...m, [idx]: false }))
                    }
                    onUpdate={(patch) => updateFormItem(idx, patch)}
                    onRemove={
                      formItems.length > 1
                        ? () =>
                            setFormItems((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                        : undefined
                    }
                  />
                ))}
              </div>
            </div>

            {/* Recebendo: o que chega em troca na permuta da farmácia (entra na CAF) */}
            {recebeNaPermuta && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span style={{ color: txtSec, fontSize: 12, fontWeight: 600 }}>
                    {soRecebe ? 'Itens consignados (entram na CAF como CONSIGNADO) *' : 'Recebendo em troca (entra no estoque da CAF) *'}
                  </span>
                  <button
                    onClick={() => setRecebidos((prev) => [...prev, emptyItem()])}
                    className="text-emerald-600 hover:text-emerald-500 flex items-center gap-1 text-sm font-medium"
                    style={{ cursor: 'pointer' }}
                  >
                    <Plus size={14} /> Adicionar item recebido
                  </button>
                </div>
                {recebidos.length === 0 ? (
                  <p className="text-sm rounded-xl p-3" style={{ color: txtMut, border: `1px dashed ${mode === 'dark' ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.15)'}` }}>
                    Nenhum item recebido. Use "Adicionar item recebido" para informar medicamento, quantidade, lote e validade do que está chegando.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {recebidos.map((ri, idx) => (
                      <FormItemRow
                        key={`rec-${idx}`}
                        idx={idx}
                        item={ri}
                        categoria={categoria}
                        mode={mode}
                        txt={txt}
                        txtSec={txtSec}
                        txtMut={txtMut}
                        inputStyle={inputStyle}
                        labelStyle={labelStyle}
                        searchValue={recSearches[idx] ?? ''}
                        showDropdown={recDropdowns[idx] ?? false}
                        filteredItems={filteredItems}
                        obrigaLote
                        onSearchChange={(v) => {
                          setRecSearches((m) => ({ ...m, [idx]: v }))
                          setRecDropdowns((m) => ({ ...m, [idx]: true }))
                          if (v !== ri.item_nome) updateRecebido(idx, { item_id: null, item_nome: v })
                        }}
                        onSelectItem={(pi) => selectRecebido(idx, pi)}
                        onCloseDropdown={() => setRecDropdowns((m) => ({ ...m, [idx]: false }))}
                        onUpdate={(patch) => updateRecebido(idx, patch)}
                        onRemove={() => removerRecebido(idx)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Acoes */}
            <div className="flex justify-end gap-3 pt-2">
              <Button
                variant="outline"
                onClick={fecharModal}
                disabled={saving}
              >
                Cancelar
              </Button>
              <Button
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={handleSave}
                disabled={saving}
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : null}
                Salvar
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ---------- Card de empréstimo na lista ----------

interface LoanCardProps {
  loan: Loan
  mode: string
  txt: string
  txtSec: string
  txtMut: string
  statusBadge: (s: Loan['status']) => React.ReactNode
  catBadge: (c: LoanCategory) => React.ReactNode
  onPrint: (loan: Loan) => void
  onEncerrar: (loan: Loan) => void
  onDevolucao?: (loan: Loan) => void
  onEstornar?: (loan: Loan) => void
  onEditar?: (loan: Loan) => void
  onExcluir?: (loan: Loan) => void
}

function LoanCard({
  loan,
  mode,
  txt,
  txtSec,
  txtMut,
  statusBadge,
  catBadge,
  onPrint,
  onEncerrar,
  onDevolucao,
  onEstornar,
  onEditar,
  onExcluir,
}: LoanCardProps) {
  const [expanded, setExpanded] = useState(false)

  const enviados = (loan.loan_items ?? []).filter((i) => i.direcao !== 'recebendo')
  const recebidosCard = (loan.loan_items ?? []).filter((i) => i.direcao === 'recebendo')
  const totalValue = enviados.reduce(
    (acc, i) => acc + (Number(i.valor_total) || 0),
    0
  )

  return (
    <div
      className="rounded-xl p-4 space-y-2"
      style={{
        background:
          mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)',
        border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'}`,
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-sm" style={{ color: txt }}>
              #{loan.loan_number} — {loan.destino}
            </span>
            {catBadge(loan.categoria)}
            {statusBadge(loan.status)}
          </div>
          <p className="text-xs mt-1" style={{ color: txtMut }}>
            {new Date(loan.created_at).toLocaleString('pt-BR', {
              day: '2-digit',
              month: '2-digit',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })}
            {totalValue > 0 && (
              <>
                {' '}
                &bull; Total:{' '}
                <span style={{ color: txtSec }}>
                  {totalValue.toLocaleString('pt-BR', {
                    style: 'currency',
                    currency: 'BRL',
                  })}
                </span>
              </>
            )}
          </p>
          {loan.devolvido_em && (
            <p className="text-xs mt-0.5" style={{ color: '#10b981' }}>
              Devolução registrada em {new Date(loan.devolvido_em).toLocaleDateString('pt-BR')} (entrou na CAF)
            </p>
          )}
          {loan.observacao && (
            <p
              className="text-xs mt-0.5 italic"
              style={{ color: txtMut }}
            >
              "{loan.observacao}"
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => setExpanded((v) => !v)}
            style={{
              fontSize: 12,
              color: txtMut,
              cursor: 'pointer',
              padding: '4px 8px',
              borderRadius: 6,
              border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)'}`,
            }}
          >
            {expanded ? 'Ocultar' : `${loan.loan_items?.length ?? 0} itens`}
          </button>
          <button
            onClick={() => onPrint(loan)}
            title="Gerar PDF"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
              color: '#3b82f6',
              cursor: 'pointer',
              padding: '4px 10px',
              borderRadius: 6,
              border: '1px solid #3b82f633',
              background: '#3b82f611',
            }}
          >
            <Printer size={13} /> PDF
          </button>
          {onDevolucao && (
            <button
              onClick={() => onDevolucao(loan)}
              title="O que voltou entra na CAF (Pagamento de empréstimo) e o registro fica Encerrado"
              style={{
                display: 'flex', alignItems: 'center', gap: 4,
                fontSize: 12, color: '#0ea5e9', cursor: 'pointer', padding: '4px 10px', borderRadius: 6,
                border: '1px solid #0ea5e933', background: '#0ea5e911',
              }}
            >
              <Undo2 size={13} /> Registrar devolução
            </button>
          )}
          {loan.status === 'pending' && (
            <button
              onClick={() => onEncerrar(loan)}
              title="Marcar que o retorno (devolução ou troca) já foi recebido"
              style={{
                fontSize: 12, color: '#10b981', cursor: 'pointer', padding: '4px 10px', borderRadius: 6,
                border: '1px solid #10b98133', background: '#10b98111',
              }}
            >
              Encerrar (retorno recebido)
            </button>
          )}
          {onEstornar && (
            <button
              onClick={() => onEstornar(loan)}
              title="Desfazer: os itens voltam para o estoque e o registro fica como Cancelado"
              style={{
                fontSize: 12, color: '#ef4444', cursor: 'pointer', padding: '4px 10px', borderRadius: 6,
                border: '1px solid #ef444433', background: '#ef444411',
              }}
            >
              Estornar
            </button>
          )}
          {onEditar && (
            <button
              onClick={() => onEditar(loan)}
              title="Editar destino, categoria, observação e itens"
              style={{
                display: 'flex', alignItems: 'center', gap: 4,
                fontSize: 12, color: '#8b5cf6', cursor: 'pointer', padding: '4px 10px', borderRadius: 6,
                border: '1px solid #8b5cf633', background: '#8b5cf611',
              }}
            >
              <Pencil size={13} /> Editar
            </button>
          )}
          {onExcluir && (
            <button
              onClick={() => onExcluir(loan)}
              title="Excluir o registro (o que entrou na CAF pela permuta sai do estoque)"
              style={{
                display: 'flex', alignItems: 'center', gap: 4,
                fontSize: 12, color: '#ef4444', cursor: 'pointer', padding: '4px 10px', borderRadius: 6,
                border: '1px solid #ef444433', background: '#ef444411',
              }}
            >
              <Trash2 size={13} /> Excluir
            </button>
          )}
        </div>
      </div>

      {expanded && enviados.length > 0 && (
        <ItensTabela titulo={recebidosCard.length > 0 ? 'Enviados' : null} itens={enviados} mode={mode} txt={txt} txtSec={txtSec} txtMut={txtMut} />
      )}
      {expanded && recebidosCard.length > 0 && (
        <ItensTabela titulo={loan.categoria === 'consignacao' ? 'Consignados recebidos (na CAF como CONSIGNADO)' : 'Recebidos em troca (entraram na CAF)'} itens={recebidosCard} mode={mode} txt={txt} txtSec={txtSec} txtMut={txtMut} />
      )}
    </div>
  )
}

function ItensTabela({ titulo, itens, mode, txt, txtSec, txtMut }: {
  titulo: string | null
  itens: LoanItem[]
  mode: string
  txt: string
  txtSec: string
  txtMut: string
}) {
  return (
    <div className="mt-2">
      {titulo && (
        <p style={{ fontSize: 12, fontWeight: 700, color: txtSec, margin: '4px 0' }}>{titulo}</p>
      )}
      <div
        className="rounded-lg overflow-hidden"
        style={{
          border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'}`,
        }}
      >
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ background: mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)' }}>
              {['Produto', 'Lote', 'Validade', 'Qtd', 'Vlr Unit', 'Vlr Total'].map((h) => (
                <th key={h} style={{ padding: '6px 10px', textAlign: 'left', color: txtMut, fontWeight: 600 }}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {itens.map((li, i) => (
              <tr
                key={li.id ?? i}
                style={{ borderTop: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)'}` }}
              >
                <td style={{ padding: '6px 10px', color: txt }}>{li.item_nome}</td>
                <td style={{ padding: '6px 10px', color: txtSec }}>{li.batch_number || '—'}</td>
                <td style={{ padding: '6px 10px', color: txtSec }}>{li.expiry_date ? fmtDate(li.expiry_date) : '—'}</td>
                <td style={{ padding: '6px 10px', color: txt }}>{li.quantity}</td>
                <td style={{ padding: '6px 10px', color: txtSec }}>{fmtCurrency(li.valor_unit)}</td>
                <td style={{ padding: '6px 10px', color: txtSec }}>{fmtCurrency(li.valor_total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ---------- Linha de item no formulario ----------

interface FormItemRowProps {
  idx: number
  item: LoanItem
  categoria: LoanCategory
  mode: string
  txt: string
  txtSec: string
  txtMut: string
  inputStyle: React.CSSProperties
  labelStyle: React.CSSProperties
  searchValue: string
  showDropdown: boolean
  filteredItems: (s: string) => PharmacyItemRow[]
  onSearchChange: (v: string) => void
  onSelectItem: (pi: PharmacyItemRow) => void
  onCloseDropdown: () => void
  onUpdate: (patch: Partial<LoanItem>) => void
  onRemove?: () => void
  // Item recebido na permuta: lote e validade obrigatórios (entram na CAF).
  obrigaLote?: boolean
}

function FormItemRow({
  idx: _idx,
  item,
  categoria,
  mode,
  txt,
  txtSec: _txtSec,
  txtMut,
  inputStyle,
  labelStyle,
  searchValue,
  showDropdown,
  filteredItems,
  onSearchChange,
  onSelectItem,
  onCloseDropdown,
  onUpdate,
  onRemove,
  obrigaLote = false,
}: FormItemRowProps) {
  const showValues = categoria !== 'troca_validade'

  return (
    <div
      className="rounded-xl p-3 space-y-3"
      style={{
        background:
          mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)',
        border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)'}`,
        position: 'relative',
      }}
    >
      {onRemove && (
        <button
          onClick={onRemove}
          style={{
            position: 'absolute',
            top: 10,
            right: 10,
            color: '#ef4444',
            cursor: 'pointer',
          }}
          title="Remover item"
        >
          <Trash2 size={15} />
        </button>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* Busca de produto */}
        <div style={{ position: 'relative' }}>
          <label style={labelStyle}>
            <Search
              size={11}
              style={{ display: 'inline', marginRight: 4 }}
            />
            Produto *
          </label>
          <input
            style={inputStyle}
            placeholder="Buscar pelo nome ou código..."
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            onFocus={() => onSearchChange(searchValue)}
            onBlur={() => setTimeout(onCloseDropdown, 200)}
          />
          {showDropdown && filteredItems(searchValue).length > 0 && (
            <div
              style={{
                position: 'absolute',
                top: '100%',
                left: 0,
                right: 0,
                zIndex: 100,
                background: mode === 'dark' ? '#0f1a24' : '#fff',
                border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)'}`,
                borderRadius: 10,
                marginTop: 4,
                maxHeight: 200,
                overflowY: 'auto',
              }}
            >
              {filteredItems(searchValue).map((pi) => (
                <button
                  key={pi.id}
                  onMouseDown={() => onSelectItem(pi)}
                  style={{
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    padding: '8px 12px',
                    fontSize: 13,
                    color: txt,
                    cursor: 'pointer',
                    borderBottom: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)'}`,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>{pi.name}</span>
                  {pi.code && (
                    <span
                      style={{
                        color: txtMut,
                        marginLeft: 6,
                        fontSize: 11,
                      }}
                    >
                      {pi.code}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Quantidade */}
        <div>
          <label style={labelStyle}>Quantidade *</label>
          <input
            type="text"
            inputMode="numeric"
            style={inputStyle}
            value={item.quantity || ''}
            onChange={(e) =>
              // vazio fica vazio (antes parseInt(v)||1 fazia "5" virar "15")
              onUpdate({ quantity: lerQuantidade(e.target.value) ?? 0 })
            }
          />
        </div>

        {/* Lote */}
        <div>
          <label style={labelStyle}>Lote{obrigaLote ? ' *' : ''}</label>
          <input
            style={inputStyle}
            placeholder="Ex: LOT2024001"
            value={item.batch_number}
            onChange={(e) => onUpdate({ batch_number: e.target.value })}
          />
        </div>

        {/* Validade */}
        <div>
          <label style={labelStyle}>Validade{obrigaLote ? ' *' : ''}</label>
          <input
            type="date"
            style={inputStyle}
            value={item.expiry_date}
            onChange={(e) => onUpdate({ expiry_date: e.target.value })}
          />
        </div>

        {showValues && (
          <>
            <div>
              <label style={labelStyle}>Valor Unitário (R$)</label>
              <input
                type="number"
                min={0}
                step={0.01}
                style={inputStyle}
                placeholder="0,00"
                value={item.valor_unit ?? ''}
                onChange={(e) => {
                  const v = parseFloat(e.target.value)
                  onUpdate({ valor_unit: isNaN(v) ? null : v })
                }}
                onWheel={(e) => e.currentTarget.blur()}
              />
            </div>

            <div>
              <label style={labelStyle}>Valor Total (R$)</label>
              <input
                type="number"
                min={0}
                step={0.01}
                style={{ ...inputStyle, opacity: 0.8 }}
                placeholder="Auto"
                value={item.valor_total ?? ''}
                onChange={(e) => {
                  const v = parseFloat(e.target.value)
                  onUpdate({ valor_total: isNaN(v) ? null : v })
                }}
                onWheel={(e) => e.currentTarget.blur()}
              />
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ---------- Documento para impressao ----------

// Termo no formato que o almox já usava (modelo da Rafaela, 09/10/2026):
// carta com a lista de itens, o que vem em troca (permuta) e as assinaturas.
const ACAO: Record<LoanCategory, string> = {
  emprestimo: 'EMPRÉSTIMO', doacao: 'DOAÇÃO', permuta: 'PERMUTA', troca_validade: 'TROCA POR VALIDADE', consignacao: 'CONSIGNAÇÃO',
}

function PrintDocument({ loan, unidades, autor }: { loan: Loan; unidades: Record<string, string>; autor: string }) {
  const material = loan.modulo === 'almoxarifado' ? 'MATERIAL' : 'MEDICAMENTO'
  const plural = loan.modulo === 'almoxarifado' ? 'materiais' : 'medicamentos'
  const dataExtenso = new Date(loan.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })
  const todos = loan.loan_items ?? []
  const recebidosDoc = todos.filter((li) => li.direcao === 'recebendo')
  const consignacao = loan.categoria === 'consignacao'
  // Permuta da farmácia: o "Por:" lista os itens recebidos (com lote/validade);
  // registros antigos e almox seguem no texto livre de contrapartida.
  const troca = recebidosDoc.length > 0 && !consignacao
    ? recebidosDoc.map((li) => `${li.item_nome}: ${li.quantity} ${unidades[li.item_id ?? ''] ?? 'un'} (lote ${li.batch_number || '—'}${li.expiry_date ? `, validade ${fmtDate(li.expiry_date)}` : ''})`)
    : (loan.contrapartida ?? '').split('\n').map((t) => t.trim()).filter(Boolean)
  const setor = loan.modulo === 'almoxarifado' ? 'Almoxarifado' : 'Farmácia'
  // Valores no termo (Rafaela 29/10). Troca por validade não tem valor.
  const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  // Consignação: a lista é do que chegou. Demais: do que sai.
  const itens = consignacao ? recebidosDoc : todos.filter((li) => li.direcao !== 'recebendo')
  const comValor = loan.categoria !== 'troca_validade' && itens.some((li) => li.valor_total != null)
  const totalGeral = itens.reduce((s, li) => s + (Number(li.valor_total) || 0), 0)
  const usaRecebidos = recebidosDoc.length > 0 && !consignacao
  const comValorRec = usaRecebidos && loan.categoria !== 'troca_validade' && recebidosDoc.some((li) => li.valor_total != null)
  const totalRec = recebidosDoc.reduce((s, li) => s + (Number(li.valor_total) || 0), 0)
  return (
    <div style={{ fontFamily: 'Arial, sans-serif', fontSize: 13, color: '#000', padding: '20mm', maxWidth: '180mm', margin: '0 auto', lineHeight: 1.6 }}>
      <div style={{ textAlign: 'center', marginBottom: 6 }}>
        <img src="/assets/logo-fesf-colorida.png" alt="FESF SUS" style={{ height: 42 }} />
      </div>
      <p style={{ textAlign: 'center', fontWeight: 700, fontSize: 14, margin: 0 }}>Hospital Estadual Costa dos Coqueiros</p>
      <p style={{ textAlign: 'right', margin: '18px 0 0' }}>{dataExtenso}</p>
      <p style={{ textAlign: 'center', fontWeight: 700, margin: '18px 0 4px' }}>{ACAO[loan.categoria]} DE {material}</p>
      <p style={{ textAlign: 'center', fontSize: 11, color: '#555', margin: '0 0 18px' }}>Nº {loan.loan_number}</p>
      <p style={{ margin: '0 0 10px' }}>Prezados,</p>
      <p style={{ margin: '0 0 10px' }}>
        {consignacao ? (
          <>Recebemos em caráter de <strong>CONSIGNAÇÃO</strong> de <strong>{loan.destino}</strong> os seguintes {plural}, que ficam no estoque da CAF identificados como <strong>CONSIGNADOS</strong>:</>
        ) : (
          <>Estamos enviando em caráter de <strong>{ACAO[loan.categoria]}</strong> para <strong>{loan.destino}</strong> os seguintes {plural}:</>
        )}
      </p>
      <ul style={{ margin: '0 0 12px', paddingLeft: 22 }}>
        {itens.map((li, i) => (
          <li key={li.id ?? i}>
            {li.item_nome}: <strong>{li.quantity} {unidades[li.item_id ?? ''] ?? 'un'}</strong>
            {(li.batch_number || li.expiry_date) && (
              <span style={{ fontSize: 11, color: '#444' }}>
                {' '}(lote {li.batch_number || '—'}{li.expiry_date ? `, validade ${fmtDate(li.expiry_date)}` : ''})
              </span>
            )}
            {comValor && li.valor_total != null && (
              <span>
                {' '}· {li.valor_unit != null ? `${brl(Number(li.valor_unit))} cada = ` : ''}<strong>{brl(Number(li.valor_total))}</strong>
              </span>
            )}
          </li>
        ))}
      </ul>
      {comValor && (
        <p style={{ margin: '0 0 12px', textAlign: 'right' }}>Valor total: <strong>{brl(totalGeral)}</strong></p>
      )}
      {troca.length > 0 && (
        <>
          <p style={{ margin: '0 0 4px' }}>Por:</p>
          <ul style={{ margin: '0 0 12px', paddingLeft: 22 }}>
            {troca.map((t, i) => {
              // Valores dos recebidos no termo (Cris, 22/12).
              const li = usaRecebidos ? recebidosDoc[i] : null
              return (
                <li key={i}>
                  {t}
                  {comValorRec && li && li.valor_total != null && (
                    <span>
                      {' '}· {li.valor_unit != null ? `${brl(Number(li.valor_unit))} cada = ` : ''}<strong>{brl(Number(li.valor_total))}</strong>
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
          {comValorRec && (
            <p style={{ margin: '0 0 12px', textAlign: 'right' }}>Valor total recebido: <strong>{brl(totalRec)}</strong></p>
          )}
        </>
      )}
      {loan.observacao && <p style={{ margin: '0 0 12px' }}>Observação: {loan.observacao}</p>}
      <p style={{ margin: '24px 0 0' }}>Atenciosamente,</p>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 40, marginTop: 48 }}>
        <div style={{ flex: 1 }}>
          <div style={{ borderTop: '1px solid #000', paddingTop: 4 }}>
            <div>{autor || ' '}</div>
            <div>{setor}</div>
            <div>Hospital Estadual Costa dos Coqueiros</div>
          </div>
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ borderTop: '1px solid #000', paddingTop: 4 }}>
            <div>Recebido por (nome legível e documento)</div>
            <div style={{ marginTop: 18 }}>Em: ____/____/________</div>
          </div>
        </div>
      </div>
    </div>
  )
}
