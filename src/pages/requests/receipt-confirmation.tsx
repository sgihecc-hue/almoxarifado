import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  PackageCheck,
  Loader2,
  CheckCircle2,
  Calendar,
  Building2,
  User,
  AlertCircle,
  FileText,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { format } from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { supabase } from '@/lib/supabase'
import { requestService } from '@/lib/services/requests'
import { formatRequestNumber } from '@/lib/utils/request'
import { useModule } from '@/contexts/module'
import { departmentBelongsToStock } from '@/lib/constants/stock-locations'
import { lerQuantidade } from '@/lib/utils/seguro'
import { getErrorMessage } from '@/lib/utils/error-messages'

interface RequestItem {
  id: string
  quantity: number                // qtd LIBERADA (approved) — a que sera recebida
  requested_quantity: number      // qtd original solicitada (mostrada como referencia se diferente)
  item_name: string
  item_code: string
  item_unit?: string
}

interface DeliveredRequest {
  id: string
  request_number: string | null
  requester_name: string
  department_name: string
  delivered_at: string | null
  delivered_by_name: string
  created_at: string
  items: RequestItem[]
}

// Conferência de MATERIAL (Satélite Térreo). Uma linha por item do pedido, com
// lote/validade/quantidade digitados por quem recebeu — é a contagem física
// que vale, não o que o almoxarifado diz ter mandado.
interface MaterialReceiptForm {
  request_item_id: string
  item_id: string
  batch_number: string
  expiry_date: string
  quantity: string
  // Conversao explicita da unidade do almox (caixa/pacote) para a unidade
  // contada aqui. 1 = mesma unidade. O banco recusa recebido > fornecido x fator.
  fator: string
  unit: string
  // Item que NAO chegou. Fica de fora da confirmacao em vez de travar o pedido
  // inteiro: os que chegaram sao creditados e este continua pendente.
  nao_recebido?: boolean
}

// Recorte da lista de material: pedidos dos últimos 60 dias. Sem isso a tela
// carregaria o histórico inteiro do satélite.
const MATERIAL_JANELA_DIAS = 60

function Toast({ message, type, onClose }: { message: string; type: 'success' | 'error'; onClose: () => void }) {
  useEffect(() => {
    const t = setTimeout(onClose, 4000)
    return () => clearTimeout(t)
  }, [onClose])

  return (
    <div className={`fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3 rounded-xl shadow-lg text-white transition-all ${
      type === 'success' ? 'bg-green-600' : 'bg-red-600'
    }`}>
      {type === 'success' ? <CheckCircle2 className="w-5 h-5" /> : <AlertCircle className="w-5 h-5" />}
      <span className="text-sm font-medium">{message}</span>
    </div>
  )
}

export function ReceiptConfirmation() {
  const navigate = useNavigate()
  const { activeStock } = useModule()
  const [requests, setRequests] = useState<DeliveredRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [confirming, setConfirming] = useState<string | null>(null)
  const confirmandoRef = useRef(false)
  // Erro ao carregar: antes a tela mostrava "Nenhum pedido aguardando".
  const [erroCarga, setErroCarga] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null)
  // Formulário da conferência de material, indexado por request_item_id.
  const [forms, setForms] = useState<Record<string, MaterialReceiptForm>>({})

  // Satélite Térreo (e qualquer estoque de material) usa o fluxo de conferência
  // item a item. Os demais estoques são medicamento e seguem o fluxo antigo,
  // que não muda em nada.
  const isMaterial = activeStock?.itemType === 'warehouse'

  const showToast = useCallback((message: string, type: 'success' | 'error') => {
    setToast({ message, type })
  }, [])

  // ——— Material: pedidos do almoxarifado para este satélite que ainda têm item
  // sem recebimento registrado (nada em material_receipts para o request_item).
  const loadMaterialRequests = useCallback(async () => {
    if (!activeStock) return
    try {
      setLoading(true)

      const desde = new Date()
      desde.setDate(desde.getDate() - MATERIAL_JANELA_DIAS)

      // 'delivered' e 'completed' porque o almoxarifado fecha o pedido direto
      // como 'completed' — o status do pedido é do fluxo dele, não nosso.
      const { data, error } = await supabase
        .from('requests')
        .select(`
          id,
          request_number,
          created_at,
          delivered_at,
          requester:users!requests_requester_id_fkey(full_name),
          department:departments!requests_department_id_fkey(name),
          delivered_by_user:users!requests_delivered_by_fkey(full_name),
          request_items(
            id,
            quantity,
            approved_quantity,
            supplied_quantity,
            almox_batch_number,
            almox_expiry_date,
            warehouse_item:warehouse_items(id, name, code, unit)
          )
        `)
        .eq('type', 'warehouse')
        .in('status', ['delivered', 'completed'])
        .gte('created_at', desde.toISOString())
        .order('delivered_at', { ascending: false, nullsFirst: false })

      if (error) throw error

      // Só os pedidos do setor dono deste estoque.
      const scoped = ((data || []) as any[]).filter((r) =>
        departmentBelongsToStock(r.department?.name, activeStock)
      )

      // Quais itens já foram conferidos? Uma linha em material_receipts para o
      // request_item basta pra tirar o item da lista.
      const ids = scoped.map((r) => r.id)
      let jaRecebidos = new Set<string>()
      if (ids.length > 0) {
        const { data: recs, error: recErr } = await supabase
          .from('material_receipts')
          .select('request_item_id')
          .in('request_id', ids)
        if (recErr) throw recErr
        jaRecebidos = new Set(
          (recs || []).map((r: any) => r.request_item_id).filter(Boolean)
        )
      }

      const novosForms: Record<string, MaterialReceiptForm> = {}
      const mapped: DeliveredRequest[] = scoped
        .map((req: any) => {
          const items: RequestItem[] = (req.request_items || [])
            // supplied_quantity = 0: o almoxarifado nao mandou o item, nao ha
            // o que receber (o banco recusa). Antes ficava na lista pra sempre.
            .filter((ri: any) => ri.warehouse_item && !jaRecebidos.has(ri.id) && ri.supplied_quantity !== 0)
            .map((ri: any) => {
              const item = ri.warehouse_item
              // O que o almoxarifado declarou ter liberado. Fica SO como
              // referencia na tela ("almox informou X") — NAO entra no campo.
              const sugerida = ri.supplied_quantity ?? ri.approved_quantity ?? ri.quantity
              // Quantidade nasce VAZIA de proposito: quem recebe tem que contar
              // e digitar. Quando vinha pre-preenchida, as 9 conferencias reais
              // foram salvas com o numero do almox sem uma unica edicao — em 5
              // delas o almox tinha liberado quantidade diferente da aprovada.
              // Campo pre-preenchido com botao de confirmar acima vira carimbo.
              // Lote e validade, ao contrario, vem PRONTOS do almoxarifado:
              // sao o que a pessoa confere contra a caixa.
              novosForms[ri.id] = {
                request_item_id: ri.id,
                item_id: item.id,
                batch_number: ri.almox_batch_number ?? '',
                expiry_date: ri.almox_expiry_date ?? '',
                quantity: '',
                fator: '1',
                unit: 'UN',
              }
              return {
                id: ri.id,
                quantity: sugerida,
                requested_quantity: ri.quantity,
                item_name: item?.name ?? '—',
                item_code: item?.code ?? '—',
                item_unit: item?.unit,
              } as RequestItem
            })
          return {
            id: req.id,
            request_number: req.request_number,
            requester_name: req.requester?.full_name ?? '—',
            department_name: req.department?.name ?? '—',
            delivered_at: req.delivered_at,
            delivered_by_name: req.delivered_by_user?.full_name ?? '—',
            created_at: req.created_at,
            items,
          }
        })
        .filter((r) => r.items.length > 0)

      setForms(novosForms)
      setRequests(mapped)
      setErroCarga(null)
    } catch (err) {
      console.error('ReceiptConfirmation.loadMaterialRequests:', err)
      setErroCarga('Não foi possível carregar os pedidos de material. ' + getErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [showToast, activeStock?.id])

  const loadDeliveredRequests = useCallback(async () => {
    try {
      setLoading(true)

      // Pedidos entregues aguardando confirmação de recebimento. Quem confirma
      // é o SETOR SOLICITANTE (foi ele que recebeu os itens). A RLS permite
      // delivered → completed pra qualquer user autenticado do setor.
      // Almoxarifado nao tem confirmacao de recebimento — quando o staff
      // marca como entregue no almox, o pedido ja vai pra 'completed'. So
      // pedidos de farmacia com status='delivered' aparecem nesta tela.
      const { data, error } = await supabase
        .from('requests')
        .select(`
          id,
          request_number,
          created_at,
          delivered_at,
          source_location_id,
          requester:users!requests_requester_id_fkey(full_name),
          department:departments!requests_department_id_fkey(name),
          delivered_by_user:users!requests_delivered_by_fkey(full_name),
          request_items(
            id,
            quantity,
            approved_quantity,
            supplied_quantity,
            pharmacy_item:pharmacy_items(id, name, code, unit),
            warehouse_item:warehouse_items(id, name, code, unit)
          )
        `)
        .eq('status', 'delivered')
        .eq('type', 'pharmacy')
        // Recente → antigo (usuário rola até achar; entregas de hoje no topo)
        .order('delivered_at', { ascending: false, nullsFirst: false })

      if (error) throw error

      const raw = (data || []) as any[]

      // Se o operador está num estoque (satélite/CAF), só mostra pedidos que
      // aquele setor solicitou — quem confirma recebimento é quem pediu.
      const scoped = activeStock
        ? raw.filter((r) => departmentBelongsToStock(r.department?.name, activeStock))
        : raw

      const mapped: DeliveredRequest[] = scoped.map((req: any) => ({
        id: req.id,
        request_number: req.request_number,
        requester_name: req.requester?.full_name ?? '—',
        department_name: req.department?.name ?? '—',
        delivered_at: req.delivered_at,
        delivered_by_name: req.delivered_by_user?.full_name ?? '—',
        created_at: req.created_at,
        items: (req.request_items || []).map((ri: any) => {
          const item = ri.pharmacy_item ?? ri.warehouse_item
          // No recebimento aparece a quantidade LIBERADA (approved) — nao
          // a original solicitada. Se por algum motivo approved nao foi
          // preenchido, cai pra supplied ou pra quantity como fallback.
          const finalQty = ri.approved_quantity ?? ri.supplied_quantity ?? ri.quantity
          return {
            id: ri.id,
            quantity: finalQty,
            requested_quantity: ri.quantity,
            item_name: item?.name ?? '—',
            item_code: item?.code ?? '—',
            item_unit: item?.unit,
          } as RequestItem
        }),
      }))

      setRequests(mapped)
      setErroCarga(null)
    } catch (err) {
      console.error('ReceiptConfirmation.loadDeliveredRequests:', err)
      setErroCarga('Não foi possível carregar os pedidos entregues. ' + getErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [showToast, activeStock?.id])

  useEffect(() => {
    if (isMaterial) loadMaterialRequests()
    else loadDeliveredRequests()
  }, [isMaterial, loadMaterialRequests, loadDeliveredRequests])

  function updateForm(itemId: string, campo: keyof MaterialReceiptForm, valor: string) {
    setForms((prev) => ({ ...prev, [itemId]: { ...prev[itemId], [campo]: valor } }))
  }

  // Conferência de material: manda lote/validade/quantidade de cada item pra
  // RPC, que credita o estoque DESTE local. Não mexe no almoxarifado.
  async function handleConfirmMaterial(req: DeliveredRequest) {
    if (!activeStock || confirmandoRef.current) return
    confirmandoRef.current = true
    try {
      setConfirming(req.id)

      // Confirmacao PARCIAL: manda so o que foi conferido. Item marcado como
      // "nao chegou" vai como nao_chegou: o banco fecha o item sem creditar
      // nada e ele sai da lista (antes ficava pendente pra sempre, 02/12).
      // Quantidade vazia ou zero deixa o item pendente pra conferir depois.
      // Quem esquecer de preencher ve TODOS os faltantes de uma vez.
      const semQuantidade: string[] = []
      const acimaDoFornecido: string[] = []
      const conversoes: string[] = []
      const naoChegou: string[] = []
      const payload: Array<Record<string, unknown>> = []

      for (const item of req.items) {
        const f = forms[item.id]
        if (f?.nao_recebido) {
          naoChegou.push(item.item_name)
          payload.push({ request_item_id: item.id, item_id: f.item_id, nao_chegou: true })
          continue
        }
        const qtd = lerQuantidade(f?.quantity)
        // Zero digitado = fica pendente (nao trava a confirmacao dos outros,
        // pedido 50204, 04/11). Pra fechar o item, marcar "nao chegou".
        if (qtd === 0) continue
        if (qtd === null || qtd < 0) {
          semQuantidade.push(item.item_name)
          continue
        }
        const fator = lerQuantidade(f?.fator || '1')
        if (fator === null || fator < 1 || fator > 1000) {
          throw new Error(`Fator de conversão inválido em "${item.item_name}" (use um inteiro de 1 a 1000).`)
        }
        const limite = item.quantity * fator
        if (qtd > limite) {
          acimaDoFornecido.push(`${item.item_name}: recebido ${qtd}, fornecido ${item.quantity} ${item.item_unit ?? ''} x ${fator} = ${limite}`)
          continue
        }
        if (fator !== 1) {
          conversoes.push(`${item.item_name}: ${item.quantity} ${item.item_unit ?? ''} x ${fator} = ${limite} UN (recebido ${qtd})`)
        }
        payload.push({
          request_item_id: item.id,
          item_id: f.item_id,
          quantity: qtd,
          fator,
          batch_number: f.batch_number?.trim() || null,
          expiry_date: f.expiry_date || null,
          unit: f.unit?.trim() || null,
        })
      }

      if (semQuantidade.length > 0) {
        const lista = semQuantidade.join(', ')
        throw new Error(
          semQuantidade.length === 1
            ? `Informe a quantidade recebida de "${lista}" — ou marque "nao chegou".`
            // Lista curta: com nome longo de 30 itens a mensagem passava de 200
            // letras e virava "erro inesperado" (05/11, pedido 50233).
            : `${semQuantidade.length} itens sem quantidade recebida. Informe a quantidade de cada um ou marque "nao chegou".`,
        )
      }
      if (acimaDoFornecido.length > 0) {
        throw new Error(`Quantidade recebida maior que o fornecido pelo almoxarifado — confira a contagem ou o fator: ${acimaDoFornecido.join('; ')}`)
      }
      if (payload.length === 0) {
        throw new Error('Nenhum item conferido. Informe a quantidade de pelo menos um item ou marque "não chegou".')
      }
      if (conversoes.length > 0 &&
          !window.confirm(`Confirme a conversão de unidade:\n\n${conversoes.join('\n')}\n\nO estoque da ${activeStock.label} será creditado nessas quantidades.`)) {
        return
      }
      if (naoChegou.length > 0 &&
          !window.confirm(`${naoChegou.length === 1 ? 'Este item será fechado' : `Estes ${naoChegou.length} itens serão fechados`} como NÃO CHEGOU e ${naoChegou.length === 1 ? 'sai' : 'saem'} da lista, sem entrar no estoque:\n\n${naoChegou.slice(0, 15).join('\n')}${naoChegou.length > 15 ? `\n... e mais ${naoChegou.length - 15}` : ''}`)) {
        return
      }

      const { error } = await supabase.rpc('confirmar_recebimento_material', {
        p_request_id: req.id,
        p_location_code: activeStock.code,
        p_items: payload,
      })
      if (error) throw error

      const creditados = payload.length - naoChegou.length
      const pendentes = req.items.length - payload.length
      const partes: string[] = []
      if (creditados > 0) partes.push(`${creditados} ${creditados === 1 ? 'item creditado' : 'itens creditados'}`)
      if (naoChegou.length > 0) partes.push(`${naoChegou.length} como não chegou`)
      if (pendentes > 0) partes.push(`${pendentes} ${pendentes === 1 ? 'continua pendente' : 'continuam pendentes'}`)
      showToast(partes.join('. ') + '.', 'success')
      // Recarrega em vez de remover o pedido: numa confirmacao parcial ele
      // precisa continuar na lista, mostrando so o que ainda falta conferir.
      await loadMaterialRequests()
    } catch (err: any) {
      console.error('ReceiptConfirmation.handleConfirmMaterial:', err)
      showToast(getErrorMessage(err), 'error')
    } finally {
      setConfirming(null)
      confirmandoRef.current = false
    }
  }

  async function handleConfirm(req: DeliveredRequest) {
    if (confirmandoRef.current) return
    confirmandoRef.current = true
    try {
      setConfirming(req.id)
      await requestService.confirmReceipt(req.id)
      showToast('Recebimento confirmado com sucesso!', 'success')
      setRequests((prev) => prev.filter((r) => r.id !== req.id))
    } catch (err: any) {
      console.error('ReceiptConfirmation.handleConfirm:', err)
      showToast(getErrorMessage(err), 'error')
    } finally {
      setConfirming(null)
      confirmandoRef.current = false
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <Loader2 className="w-8 h-8 text-primary-500 animate-spin mx-auto mb-4" />
          <p className="text-gray-500">Carregando pedidos...</p>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
        <div className="flex items-center gap-3 mb-1">
          <div className="p-2 bg-green-100 rounded-lg">
            <PackageCheck className="w-6 h-6 text-green-600" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Confirmar Recebimento</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {isMaterial
                ? `Materiais entregues pelo almoxarifado. Informe lote, validade e a quantidade realmente recebida — mostrando os pedidos dos últimos ${MATERIAL_JANELA_DIAS} dias.`
                : 'Pedidos entregues aguardando confirmação. Confira os itens e confirme o recebimento.'}
            </p>
          </div>
        </div>

        {requests.length > 0 && (
          <div className="mt-4 inline-flex items-center gap-2 px-3 py-1.5 bg-yellow-50 border border-yellow-200 rounded-lg">
            <AlertCircle className="w-4 h-4 text-yellow-600" />
            <span className="text-sm text-yellow-700 font-medium">
              {requests.length} pedido{requests.length !== 1 ? 's' : ''} aguardando confirmação
            </span>
          </div>
        )}
      </div>

      {erroCarga && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center justify-between gap-4">
          <p className="text-sm text-red-700">{erroCarga}</p>
          <Button variant="outline" size="sm" onClick={() => (isMaterial ? loadMaterialRequests() : loadDeliveredRequests())}>
            Tentar de novo
          </Button>
        </div>
      )}

      {/* Empty state */}
      {requests.length === 0 && !erroCarga && (
        <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-16 text-center">
          <div className="flex flex-col items-center gap-4">
            <div className="p-4 bg-gray-100 rounded-full">
              <PackageCheck className="w-10 h-10 text-gray-400" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-gray-700">Nenhum pedido aguardando confirmação</h2>
              <p className="text-sm text-gray-500 mt-1">
                {isMaterial
                  ? `Nenhum material dos últimos ${MATERIAL_JANELA_DIAS} dias está pendente de conferência. Assim que o almoxarifado entregar um pedido, ele aparece aqui.`
                  : 'Quando um pedido for marcado como entregue, ele aparecerá aqui para confirmação.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Requests list */}
      {requests.length > 0 && (
        <div className="space-y-4">
          {requests.map((req, index) => (
            <div
              key={req.id}
              onClick={() => navigate(`/requests/${req.id}`)}
              className={`bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden cursor-pointer hover:shadow-md hover:border-gray-200 transition-all ${
                index % 2 === 0 ? 'border-l-4 border-l-green-400' : 'border-l-4 border-l-blue-400'
              }`}
            >
              {/* Card Header */}
              <div className="p-5 border-b border-gray-50">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-3">
                    {/* Request number */}
                    <div className="flex items-center gap-2 px-3 py-1.5 bg-white rounded-lg border border-gray-200 shadow-sm">
                      <span className="text-xs text-gray-500">Pedido Nº</span>
                      <span className="text-base font-semibold text-gray-900">
                        {req.request_number ?? formatRequestNumber(req.id)}
                      </span>
                    </div>

                    {/* Requester */}
                    <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-gray-50 border border-gray-200">
                      <User className="w-4 h-4 text-gray-500" />
                      <span className="text-xs text-gray-400">Solicitante:</span>
                      <span className="text-sm font-medium text-gray-700">{req.requester_name}</span>
                    </div>

                    {/* Department */}
                    <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-green-50 border border-green-200">
                      <Building2 className="w-4 h-4 text-green-500" />
                      <span className="text-xs text-green-400">Setor:</span>
                      <span className="text-sm font-medium text-green-700">{req.department_name}</span>
                    </div>

                    {/* Delivered at */}
                    {req.delivered_at && (
                      <div className="flex items-center gap-2 text-gray-500">
                        <Calendar className="w-4 h-4" />
                        <span className="text-sm">
                          Entregue em{' '}
                          {format(new Date(req.delivered_at), "dd/MM/yyyy 'às' HH:mm", { locale: ptBR })}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Acoes — Ver detalhes + Confirmar. stopPropagation nos
                      dois pra nao disparar o navigate do card. */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={(e) => {
                        e.stopPropagation()
                        navigate(`/requests/${req.id}`)
                      }}
                    >
                      <FileText className="w-4 h-4 mr-2" />
                      Ver detalhes
                    </Button>
                    <Button
                      onClick={(e) => {
                        e.stopPropagation()
                        if (isMaterial) handleConfirmMaterial(req)
                        else handleConfirm(req)
                      }}
                      disabled={confirming === req.id}
                      className="bg-green-600 hover:bg-green-700 text-white"
                      size="sm"
                    >
                      {confirming === req.id ? (
                        <>
                          <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                          Confirmando...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-4 h-4 mr-2" />
                          Confirmar Recebimento
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              </div>

              {/* Itens — material: conferência com lote/validade/quantidade.
                  stopPropagation no bloco todo pra digitar sem que o clique
                  abra os detalhes do pedido. */}
              {isMaterial && (
                <div className="p-5" onClick={(e) => e.stopPropagation()}>
                  <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">
                    Conferência ({req.items.length} {req.items.length === 1 ? 'item' : 'itens'}) — quantidade na
                    unidade da {activeStock?.label ?? 'farmácia'}
                  </p>
                  <div className="space-y-3">
                    {req.items.map((item) => {
                      const f = forms[item.id]
                      return (
                        <div
                          key={item.id}
                          className={`p-3 rounded-lg border transition-colors ${
                            f?.nao_recebido
                              ? 'bg-gray-100 border-gray-200 opacity-60'
                              : 'bg-gray-50 border-gray-100'
                          }`}
                        >
                          <div className="flex flex-wrap items-center gap-2 mb-2">
                            <span className="font-medium text-gray-900">{item.item_name}</span>
                            <span className="text-xs px-1.5 py-0.5 bg-white border border-gray-200 rounded text-gray-500">
                              {item.item_code}
                            </span>
                            <span className="text-[11px] text-gray-400">
                              almox. informou {item.quantity}
                              {item.item_unit ? ` ${item.item_unit}` : ''}
                            </span>
                            {/* Item que nao chegou: sai desta confirmacao e
                                continua pendente, sem travar os que chegaram. */}
                            <label className="ml-auto flex items-center gap-1.5 text-[11px] text-gray-500 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={!!f?.nao_recebido}
                                onChange={(e) =>
                                  setForms((prev) => ({
                                    ...prev,
                                    [item.id]: { ...prev[item.id], nao_recebido: e.target.checked },
                                  }))
                                }
                                className="rounded border-gray-300"
                              />
                              não chegou
                            </label>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
                            {/* Lote e Validade vem do ALMOXARIFADO e sao so
                                leitura: quem recebe nao digita data nem lote,
                                so conta e digita a quantidade. */}
                            <div>
                              <label className="block text-[11px] text-gray-500 mb-1">Lote</label>
                              <div className="w-full px-2 py-1.5 text-sm bg-gray-100 border border-gray-200 rounded-lg text-gray-700 truncate">
                                {f?.batch_number || <span className="text-gray-400">sem lote</span>}
                              </div>
                            </div>
                            <div>
                              <label className="block text-[11px] text-gray-500 mb-1">Validade</label>
                              <div className="w-full px-2 py-1.5 text-sm bg-gray-100 border border-gray-200 rounded-lg text-gray-700">
                                {f?.expiry_date
                                  ? new Date(f.expiry_date + 'T00:00:00').toLocaleDateString('pt-BR')
                                  : <span className="text-gray-400">—</span>}
                              </div>
                            </div>
                            <div>
                              <label className="block text-[11px] font-semibold text-gray-700 mb-1">Qtd. recebida *</label>
                              {/* type="text" + inputMode="numeric" em vez de
                                  type="number": tira as setinhas de incremento
                                  (em tela de toque sem teclado elas viravam o
                                  unico jeito de preencher), abre o teclado
                                  numerico no tablet e impede a rodinha do mouse
                                  de alterar o valor sem querer. So digito entra;
                                  tocar no campo ja seleciona o que estava la. */}
                              <input
                                type="text"
                                inputMode="numeric"
                                pattern="[0-9]*"
                                autoComplete="off"
                                placeholder="0"
                                value={f?.quantity ?? ''}
                                disabled={!!f?.nao_recebido}
                                onFocus={(e) => e.currentTarget.select()}
                                onChange={(e) =>
                                  updateForm(item.id, 'quantity', e.target.value.replace(/\D/g, ''))
                                }
                                className="w-full px-3 py-2 text-base font-semibold tabular-nums text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-300 disabled:bg-gray-100 disabled:text-gray-400"
                              />
                            </div>
                            {/* Fator: quantas unidades desta farmacia vem em
                                cada unidade do almox (ex. caixa com 100 = 100).
                                1 = mesma unidade. Limita o recebido. */}
                            <div>
                              <label className="block text-[11px] text-gray-500 mb-1">
                                Un. por {item.item_unit || 'UN'}
                              </label>
                              <input
                                type="text"
                                inputMode="numeric"
                                autoComplete="off"
                                value={f?.fator ?? '1'}
                                disabled={!!f?.nao_recebido}
                                onFocus={(e) => e.currentTarget.select()}
                                onChange={(e) => updateForm(item.id, 'fator', e.target.value.replace(/\D/g, ''))}
                                className="w-full px-3 py-2 text-base tabular-nums text-center border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-primary-300 disabled:bg-gray-100 disabled:text-gray-400"
                              />
                              {(() => {
                                const fat = lerQuantidade(f?.fator || '1') ?? 1
                                return (
                                  <p className="text-[10px] text-gray-500 mt-1">
                                    {item.quantity} {item.item_unit || 'UN'} × {fat} = {(item.quantity * fat).toLocaleString('pt-BR')} UN (máx.)
                                  </p>
                                )
                              })()}
                            </div>
                            {/* Unidade e informativa: o valor gravado continua
                                o mesmo de antes ('UN'), so deixou de ser
                                digitavel — quem recebe so conta a quantidade. */}
                            <div>
                              <label className="block text-[11px] text-gray-500 mb-1">Unidade</label>
                              <div className="w-full px-2 py-1.5 text-sm bg-gray-100 border border-gray-200 rounded-lg text-gray-700">
                                {f?.unit || 'UN'}
                              </div>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <p className="text-[11px] text-gray-400 mt-3">
                    Conte o que chegou e digite na unidade desta farmácia. Se o almoxarifado mandou em
                    caixa/pacote, informe quantas unidades vêm em cada uma: o recebido não pode passar do
                    fornecido × esse número.
                  </p>
                </div>
              )}

              {/* Items */}
              {!isMaterial && (
              <div className="p-5">
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">
                  Itens ({req.items.length})
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {req.items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between p-3 bg-gray-50 rounded-lg border border-gray-100"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-gray-900 truncate">{item.item_name}</p>
                        <span className="text-xs px-1.5 py-0.5 bg-white border border-gray-200 rounded text-gray-500">
                          {item.item_code}
                        </span>
                      </div>
                      <div className="text-right shrink-0 ml-3">
                        <div className="flex flex-col items-end gap-0.5">
                          <span className="text-sm font-semibold text-gray-800 whitespace-nowrap">
                            {item.quantity}
                            {item.item_unit ? ` ${item.item_unit}` : ''}
                          </span>
                          {item.requested_quantity !== item.quantity && (
                            <span className="text-[10px] text-gray-400 whitespace-nowrap" title="Quantidade originalmente solicitada">
                              solic.: {item.requested_quantity}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Toast */}
      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          onClose={() => setToast(null)}
        />
      )}
    </div>
  )
}
