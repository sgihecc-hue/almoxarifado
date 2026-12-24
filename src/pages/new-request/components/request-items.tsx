import { useState, useEffect, useRef } from 'react'
import { Search, Plus, Minus, Loader2, Bed } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import type { Item } from '@/lib/services/items'
import { supabase } from '@/lib/supabase'
import { buscarTodas, lerQuantidade, normalizarBusca } from '@/lib/utils/seguro'
import { useAuth } from '@/contexts/auth'
import { SAT_T_SOROS, SAT_T_STOCK_ID } from '@/lib/constants/stock-locations'
import { useModule } from '@/contexts/module'
import { z } from 'zod'

// Item that requires special patient info
const COLCHAO_CASCA_OVO_CODE = '65.30.19.00114671-8'
// Itens individuais por paciente: abrem o quadro de paciente/leito/ala e
// aceitam uma linha por paciente. Pelo id (codigos SC03/SC04 sao provisorios).
// 02/10/2026: canulas de traqueostomia Blue Line nº 7 e nº 8 (pedido do almox).
const ITENS_POR_PACIENTE_IDS = new Set([
  '98f7aa98-ff6a-40ca-97d8-05cde0a1ac6e', // CANULA PARA TRAQUEOSTOMIA Nº 7 BLUE LINE
  '90593007-d403-444b-9514-f63901185511', // CANULA PARA TRAQUEOSTOMIA Nº 8 BLUE LINE
  'd522f6a0-ec1a-402e-9c73-8b98a555310e', // CANULA PARA TRAQUEOSTOMIA BLUE LINE Nº 7,5 (Rafaela 22/10)
])
const exigePaciente = (item: { id?: string; code?: string | null }) =>
  item.code === COLCHAO_CASCA_OVO_CODE || (!!item.id && ITENS_POR_PACIENTE_IDS.has(item.id))

const itemSchema = z.object({
  id: z.string().uuid('ID inválido'),
  quantity: z.number().min(1, 'Quantidade deve ser maior que 0'),
  patient_name: z.string().optional(),
  patient_bed: z.string().optional(),
  patient_ward: z.string().optional(),
  nurse_name: z.string().optional(),
  // pedido repetido p/ o mesmo paciente em menos de 5 dias (Rafa 22/12)
  repeticao: z.string().optional(),
  // registro do paciente (prontuario) vindo da lista de internados da Regulacao
  patient_registro: z.string().optional(),
  // Cânulas Blue Line (09/10/2026, pedido da Rafaela): médico e fisioterapeuta
  doctor_name: z.string().optional(),
  physio_name: z.string().optional(),
  // Cânula de reserva sem paciente (Rafaela 24/12: 1 de cada p/ emergência no feriado,
  // a pedido da Diretoria Médica). Guarda o motivo; doctor_name = quem autorizou.
  reserva: z.string().optional(),
  _uid: z.string().optional(),
  // justificativa para itens de farmacia
  justificativa_motivo: z.string().optional(),
  justificativa_patient_name: z.string().optional(),
  justificativa_prontuario: z.string().optional(),
  // lote selecionado
  // batch_number/expiry_date removidos — solicitante nao escolhe lote.
})

export type RequestItem = z.infer<typeof itemSchema>

// ID único por linha no cliente — permite múltiplas entradas do mesmo item
// (ex: Colchão Casca de Ovo, uma entrada por paciente)
const makeUid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`

interface RequestItemsProps {
  type: 'pharmacy' | 'warehouse'
  /** Pedido de material atendido pela Satelite Terreo: lista o que tem saldo nela. */
  estoqueSatTerreo?: boolean
  onSubmit: (items: RequestItem[]) => void
  defaultValues?: RequestItem[]
}



export function RequestItems({ type, estoqueSatTerreo = false, onSubmit, defaultValues = [] }: RequestItemsProps) {
  const buscaRef = useRef<HTMLInputElement>(null)
  // Campo de busca ja com o cursor piscando; volta pra ele quando o guia fecha.
  useEffect(() => {
    const focar = () => setTimeout(() => buscaRef.current?.focus(), 50)
    focar()
    window.addEventListener('sgi-tour-fim', focar)
    return () => window.removeEventListener('sgi-tour-fim', focar)
  }, [])
  const { user } = useAuth()
  // Satelite Terreo so trabalha com material medico (Rafaela 04/11): pedido de
  // farmacia feito de la nao lista medicamento, que e so do Sat 1 e Sat 2.
  const { activeModule, activeStock } = useModule()
  const soMaterialMedico = type === 'pharmacy' && activeModule === 'farmacia' && activeStock?.code === 'SAT_T'
  // NINGUEM ve estoque na tela de fazer solicitacao — mesmo staff (gestor/
  // admin/atendente) que muitas vezes cria pedidos pra propria unidade.
  // Ver saldo antes de pedir vicia a solicitacao (pessoa ajusta o pedido
  // ao que tem no estoque em vez de pedir o que realmente precisa).
  // Estoque so aparece na tela de ATENDIMENTO (staff aprovando/despachando).
  void user
  const canSeeStock = false
  const [items, setItems] = useState<Item[]>([])
  // Itens do estoque da Satelite Terreo, zerados inclusive (Andressa 17/11:
  // os ADMs precisam pedir mesmo com o item em falta). So quando o pedido sai dela.
  const [comSaldoSatT, setComSaldoSatT] = useState<Set<string> | null>(null)
  const [searchTerm, setSearchTerm] = useState('')
  const [selectedItems, setSelectedItems] = useState<RequestItem[]>(
    defaultValues.map(v => (v._uid ? v : { ...v, _uid: makeUid() }))
  )
  const [loading, setLoading] = useState(true)
  const [erroItens, setErroItens] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Sincroniza selectedItems quando defaultValues muda (ex: ao "Continuar editando" rascunho)
  useEffect(() => {
    if (defaultValues.length > 0 && selectedItems.length === 0) {
      setSelectedItems(defaultValues.map(v => (v._uid ? v : { ...v, _uid: makeUid() })))
    }
  }, [defaultValues])

  // Colchao casca de ovo modal
  const [showPatientModal, setShowPatientModal] = useState(false)
  const [pendingItem, setPendingItem] = useState<Item | null>(null)
  const [patientName, setPatientName] = useState('')
  const [patientBed, setPatientBed] = useState('')
  const [patientWard, setPatientWard] = useState('')
  const [nurseName, setNurseName] = useState('')
  const [doctorName, setDoctorName] = useState('')
  const [physioName, setPhysioName] = useState('')
  // Cânulas Blue Line pedem médico e fisioterapeuta no lugar da enfermeira.
  const ehCanula = !!pendingItem?.id && ITENS_POR_PACIENTE_IDS.has(pendingItem.id)
  const [reserva, setReserva] = useState(false)
  const [motivoReserva, setMotivoReserva] = useState('')
  const ehReserva = ehCanula && reserva
  const pacienteCompleto = ehReserva
    ? motivoReserva.trim().length >= 5 && !!doctorName.trim()
    : !!patientName.trim() && !!patientBed.trim() && !!patientWard.trim() &&
      (ehCanula ? !!doctorName.trim() && !!physioName.trim() : !!nurseName.trim())
  const [patientError, setPatientError] = useState<string | null>(null)
  // Pedido do mesmo item p/ o mesmo paciente nos ultimos 5 dias (qualquer posto)
  type PedidoRecente = { request_number: number; criado_em: string; setor: string | null; leito: string | null; solicitante: string | null }
  const [recentes, setRecentes] = useState<PedidoRecente[] | null>(null)
  const [recentesDoNome, setRecentesDoNome] = useState('')
  const [motivoRepeticao, setMotivoRepeticao] = useState('')
  const [checandoRecente, setChecandoRecente] = useState(false)
  // Lista de internados (Regulacao, ultima passagem do NIR): escolher o paciente
  // em vez de digitar. Registro = prontuario; e por ele que a trava confere.
  type Internado = { registro: string; nome: string; posto: string | null; leito_label: string | null; isolamento: boolean }
  const [internados, setInternados] = useState<Internado[] | null>(null)
  const [buscaPaciente, setBuscaPaciente] = useState('')
  const [registro, setRegistro] = useState('')
  const [digitarManual, setDigitarManual] = useState(false)
  const normBusca = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  const sugestoes = (() => {
    if (!internados || registro) return []
    const q = normBusca(buscaPaciente)
    if (q.length < 2) return []
    return internados.filter((p) =>
      normBusca(p.nome).includes(q) || (p.leito_label ?? '').toLowerCase() === q.replace(/\s+/g, '') || p.registro.startsWith(q)
    ).slice(0, 8)
  })()
  const escolherInternado = (p: Internado) => {
    setRegistro(p.registro)
    setPatientName(p.nome)
    setPatientBed(p.leito_label ?? '')
    setPatientWard(p.posto ?? '')
    setBuscaPaciente('')
    setRecentes(null); setRecentesDoNome(''); setMotivoRepeticao('')
    if (patientError) setPatientError(null)
  }
  const limparPaciente = () => {
    setRegistro(''); setPatientName(''); setPatientBed(''); setPatientWard('')
    setRecentes(null); setRecentesDoNome(''); setMotivoRepeticao('')
  }


  // Cache de medication_class por item_id

  useEffect(() => {
    loadItems()
  }, [])

  async function loadItems() {
    try {
      setLoading(true)
      setErroItens(null)
      const table = type === 'pharmacy' ? 'pharmacy_items' : 'warehouse_items'
      // buscarTodas: passa do teto de 1000 linhas do PostgREST.
      const data = await buscarTodas<Item>((de, ate) => supabase
        .from(table)
        .select('*')
        .eq('is_active', true)
        .order('name')
        .order('id')
        .range(de, ate))
      if (estoqueSatTerreo && type === 'warehouse') {
        const saldos = await buscarTodas<{ item_id: string }>((de, ate) => supabase
          .from('item_stocks')
          .select('item_id')
          .eq('location_id', SAT_T_STOCK_ID)
          .eq('item_type', 'warehouse')
          .order('item_id')
          .range(de, ate))
        setComSaldoSatT(new Set(saldos.map(s => s.item_id)))
      }
      setItems(data)
    } catch (error) {
      console.error('Error loading items:', error)
      // Antes a lista ficava vazia como se nao houvesse item nenhum.
      setErroItens('Não foi possível carregar a lista de itens. Verifique a conexão e tente de novo.')
    } finally {
      setLoading(false)
    }
  }

  // Farmácia: lista TODOS os itens ativos (inclusive zerados) — sem pista de
  // estoque, para o pedido refletir necessidade real e não disponibilidade.
  // Almoxarifado: esconde itens com estoque zerado (não faz sentido pedir o
  // que não há). Regra pedida pelo usuário — vale só para 'warehouse'.
  // Busca sem acento e sem espaco (Andressa 03/11: "acido folico" ou
  // "enoxaparina 40mg" nao achavam nada). Cada palavra digitada tem que
  // aparecer no nome ou no codigo, em qualquer ordem.
  const compacto = (s: string | null | undefined) => normalizarBusca(s).replace(/[^a-z0-9]/g, '')
  const palavras = normalizarBusca(searchTerm).split(/\s+/).map(compacto).filter(Boolean)
  const filteredItems = items
    .filter(item =>
      type !== 'warehouse' || (comSaldoSatT
        ? comSaldoSatT.has(item.id)
        : ((item as any).current_stock || 0) > 0)
    )
    // Sat Terreo: mat-med da CAF + soros que ela tambem atende (Andressa 05/11).
    .filter(item => !soMaterialMedico || ['MAT/MED', 'Material Médico-Hospitalar'].includes(item.category as string) || SAT_T_SOROS.includes(item.id))
    .filter(item => {
      if (palavras.length === 0) return true
      const alvo = compacto(item.name) + ' ' + compacto(item.code)
      return palavras.every(p => alvo.includes(p))
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  const handleAddItem = async (item: Item) => {
    // Colchão Casca de Ovo: permite múltiplas entradas (uma por paciente).
    // Sempre abre o modal — a checagem de paciente duplicado ocorre ao confirmar.
    if (exigePaciente(item)) {
      setPendingItem(item)
      setPatientName('')
      setPatientBed('')
      setPatientWard('')
      setNurseName('')
      setDoctorName('')
      setPhysioName('')
      setPatientError(null)
      setRegistro('')
      setBuscaPaciente('')
      setDigitarManual(false)
      setReserva(false); setMotivoReserva('')
      setRecentes(null); setRecentesDoNome(''); setMotivoRepeticao('')
      setShowPatientModal(true)
      if (!internados) {
        supabase.from('pacientes_internados_regulacao')
          .select('registro, nome, posto, leito_label, isolamento')
          .eq('ativo', true).order('nome')
          .then(({ data }) => setInternados((data as Internado[] | null) ?? []), () => setInternados([]))
      }
      return
    }

    // Demais itens: não permite duplicar no mesmo pedido
    if (selectedItems.some(i => i.id === item.id)) return

    // Farmácia: nenhum item pede justificativa ao ser adicionado. Antes o
    // pop-up aparecia em controlados e antimicrobianos; a farmácia pediu a
    // remoção. Todos entram direto (com seleção de lote FEFO).
    if (type === 'pharmacy') {
      setSelectedItems([...selectedItems, { id: item.id, quantity: 1, _uid: makeUid() }])
      return
    }

    setSelectedItems([...selectedItems, { id: item.id, quantity: 1, _uid: makeUid() }])
  }

  const handleConfirmPatientItem = async () => {
    if (!pendingItem || !pacienteCompleto) return

    // Reserva sem paciente: sem trava de paciente repetido.
    if (ehReserva) {
      setSelectedItems([...selectedItems, {
        id: pendingItem.id,
        quantity: 1,
        reserva: motivoReserva.trim().replace(/\s*\|\s*/g, ' / ').replace(/\n+/g, ' '),
        doctor_name: doctorName.trim(),
        _uid: makeUid(),
      }])
      setShowPatientModal(false)
      setPendingItem(null)
      setPatientError(null)
      setReserva(false)
      setMotivoReserva('')
      return
    }

    // Regra: um item individual por paciente — não permite mesmo paciente duas vezes
    const normalizedName = (registro ? 'reg:' + registro : patientName.trim().toLowerCase())
    const duplicate = selectedItems.some(
      i => i.id === pendingItem.id && (i.patient_registro ? 'reg:' + i.patient_registro : i.patient_name?.trim().toLowerCase()) === normalizedName
    )
    if (duplicate) {
      setPatientError(
        `Já existe um "${pendingItem.name}" solicitado para o paciente "${patientName.trim()}". Cada item é individual — informe um paciente diferente ou cancele.`
      )
      return
    }

    // Mesmo item p/ o mesmo paciente nos ultimos 5 dias: avisa e exige motivo.
    let lista = recentes
    if (recentesDoNome !== normalizedName) {
      setChecandoRecente(true)
      try {
        const { data } = await supabase.rpc('pedido_paciente_recente', {
          p_item_id: pendingItem.id, p_paciente: patientName.trim(), p_dias: 5, p_registro: registro || null,
        })
        lista = (data as PedidoRecente[] | null) ?? []
      } catch {
        lista = []
      } finally {
        setChecandoRecente(false)
      }
      setRecentes(lista)
      setRecentesDoNome(normalizedName)
      setMotivoRepeticao('')
      if (lista.length > 0) return
    }
    if (lista && lista.length > 0 && motivoRepeticao.trim().length < 5) {
      setPatientError('Informe o motivo de pedir de novo em menos de 5 dias.')
      return
    }
    const ultimo = lista && lista.length > 0 ? lista[0] : null
    const repeticao = ultimo
      ? `pedido #${ultimo.request_number} de ${new Date(ultimo.criado_em).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}. Motivo: ${motivoRepeticao.trim().replace(/\s*\|\s*/g, ' / ').replace(/\n+/g, ' ')}`
      : undefined

    setSelectedItems([...selectedItems, {
      id: pendingItem.id,
      quantity: 1,
      ...(repeticao ? { repeticao } : {}),
      ...(registro ? { patient_registro: registro } : {}),
      patient_name: patientName.trim(),
      patient_bed: patientBed.trim(),
      patient_ward: patientWard.trim(),
      ...(ehCanula
        ? { doctor_name: doctorName.trim(), physio_name: physioName.trim() }
        : { nurse_name: nurseName.trim() }),
      _uid: makeUid(),
    }])
    setShowPatientModal(false)
    setPendingItem(null)
    setPatientError(null)
    setRecentes(null)
    setRecentesDoNome('')
    setMotivoRepeticao('')
    setRegistro('')
  }


  const handleRemoveItem = (uid: string) => {
    setSelectedItems(selectedItems.filter(item => item._uid !== uid))
  }

  const handleQuantityChange = (uid: string, quantity: number) => {
    setSelectedItems(selectedItems.map(item =>
      item._uid === uid ? { ...item, quantity } : item
    ))
  }

  const handleSubmit = async () => {
    try {
      setSubmitting(true)

      // Validação crítica antes de enviar
      if (selectedItems.length === 0) {
        alert('Por favor, selecione pelo menos um item antes de continuar.')
        return
      }

      // Validar se todas as quantidades são válidas
      const invalidItems = selectedItems.filter(item => item.quantity <= 0)
      if (invalidItems.length > 0) {
        alert('Todos os itens devem ter quantidade maior que zero.')
        return
      }

      await onSubmit(selectedItems)
    } catch (error) {
      console.error('Error submitting items:', error)
    } finally {
      setSubmitting(false)
    }
  }

  if (erroItens) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3 text-center">
        <p className="text-red-600">{erroItens}</p>
        <Button variant="outline" onClick={() => loadItems()}>Tentar de novo</Button>
      </div>
    )
  }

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


  return (
    <div className="space-y-3">
      {/* Search Items */}
      <div className="space-y-2" data-tour="busca-itens">
        <Label>Buscar Itens</Label>
        <div className="relative">
          <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4" />
          <Input
            placeholder="Digite o nome ou código do item..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            ref={buscaRef}
            autoFocus
            className="pl-9 bg-white"
          />
        </div>
      </div>

      {/* Available Items */}
      <div className="space-y-2">
        <Label>Itens Disponíveis</Label>
        <div className="border rounded-lg divide-y max-h-[clamp(120px,calc(100vh-640px),320px)] overflow-y-auto">
          {filteredItems.map(item => {
            const stock = (item as any).current_stock || 0
            const isOutOfStock = stock <= 0
            // Para solicitantes, esconde estoque e libera o botão (eles podem pedir mesmo se zerado)
            const dimRow = canSeeStock && isOutOfStock
            return (
              <div key={item.id} className={`px-3 py-2 flex items-center justify-between ${dimRow ? 'bg-red-50/50 opacity-60' : 'hover:bg-gray-50'}`}>
                <div>
                  <p className={`font-medium ${dimRow ? 'text-gray-400' : ''}`}>{item.name}</p>
                  <p className="text-sm text-gray-500">
                    {item.code} • {item.category} • {item.unit}
                    {canSeeStock && (
                      <span className={`ml-2 font-medium ${isOutOfStock ? 'text-red-500' : 'text-green-600'}`}>
                        (Estoque: {stock})
                      </span>
                    )}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleAddItem(item)}
                  disabled={(canSeeStock && isOutOfStock) || (!exigePaciente(item) && selectedItems.some(i => i.id === item.id))}
                >
                  <Plus className="w-4 h-4 mr-2" />
                  {canSeeStock && isOutOfStock ? 'Sem estoque' : 'Adicionar'}
                </Button>
              </div>
            )
          })}
          {filteredItems.length === 0 && (
            <div className="p-4 text-center text-gray-500">
              Nenhum item encontrado
            </div>
          )}
        </div>
      </div>

      {/* Selected Items */}
      <div className="space-y-2">
        <Label>Itens Selecionados</Label>
        <div className="border-2 border-emerald-200 rounded-lg divide-y divide-emerald-100 bg-emerald-50/60">
          {selectedItems.map(selectedItem => {
            const item = items.find(i => i.id === selectedItem.id)
            if (!item) return null

            const isColchao = exigePaciente(item)
            const rowKey = selectedItem._uid || item.id

            return (
              <div key={rowKey} className="px-3 py-2 flex items-center justify-between hover:bg-emerald-100/50 transition-colors">
                <div>
                  <p className="font-medium">{item.name}</p>
                  <p className="text-sm text-gray-500">
                    {item.code} • {item.category} • {item.unit}
                  </p>
                  {selectedItem.patient_name && (
                    <div className="mt-1 text-xs bg-blue-50 border border-blue-200 rounded px-2 py-1 text-blue-800">
                      <strong>Paciente:</strong> {selectedItem.patient_name} | <strong>Leito:</strong> {selectedItem.patient_bed} | <strong>Posto:</strong> {selectedItem.patient_ward}
                      {selectedItem.patient_registro ? <> | <strong>Registro:</strong> {selectedItem.patient_registro}</> : <> | <em>digitado à mão</em></>}
                      {selectedItem.nurse_name && <> | <strong>Enf:</strong> {selectedItem.nurse_name}</>}
                      {selectedItem.doctor_name && <> | <strong>Médico:</strong> {selectedItem.doctor_name}</>}
                      {selectedItem.physio_name && <> | <strong>Fisio:</strong> {selectedItem.physio_name}</>}
                    </div>
                  )}
                  {selectedItem.reserva && (
                    <div className="mt-1 text-xs bg-amber-50 border border-amber-300 rounded px-2 py-1 text-amber-900">
                      <strong>Reserva sem paciente:</strong> {selectedItem.reserva} | <strong>Médico que autorizou:</strong> {selectedItem.doctor_name}
                    </div>
                  )}
                  {selectedItem.repeticao && (
                    <div className="mt-1 text-xs bg-red-50 border border-red-300 rounded px-2 py-1 text-red-800">
                      <strong>Repetido em menos de 5 dias:</strong> {selectedItem.repeticao}
                    </div>
                  )}
                  {/* Justificativa de farmacia */}
                  {(selectedItem.justificativa_motivo || selectedItem.justificativa_patient_name) && (
                    <div className="mt-1 text-xs bg-amber-50 border border-amber-200 rounded px-2 py-1 text-amber-800 space-y-0.5">
                      {selectedItem.justificativa_motivo && (
                        <p><strong>Motivo:</strong> {selectedItem.justificativa_motivo}</p>
                      )}
                      {selectedItem.justificativa_patient_name && (
                        <p>
                          <strong>Paciente:</strong> {selectedItem.justificativa_patient_name}
                          {selectedItem.justificativa_prontuario && (
                            <> | <strong>Prontuário:</strong> {selectedItem.justificativa_prontuario}</>
                          )}
                        </p>
                      )}
                    </div>
                  )}
                  {/* Selecao de lote removida — quem faz a solicitacao NAO
                      escolhe lote. O staff da farmacia decide qual lote sai
                      no momento do ATENDIMENTO (request-details ItemRow), ja
                      olhando o fisico. */}
                </div>
                <div className="flex items-center gap-4">
                  {isColchao ? (
                    <span className="text-sm text-gray-700 px-2">
                      <strong>1 {item.unit}</strong>
                      <span className="ml-2 text-xs text-gray-500">(item individual por paciente)</span>
                    </span>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => handleQuantityChange(
                          selectedItem._uid!,
                          Math.max(1, selectedItem.quantity - 1)
                        )}
                      >
                        <Minus className="w-4 h-4" />
                      </Button>
                      <Input
                        type="number"
                        min="1"
                        value={selectedItem.quantity === 0 ? '' : selectedItem.quantity}
                        onChange={(e) => {
                          const raw = e.target.value
                          if (raw === '') {
                            handleQuantityChange(selectedItem._uid!, 0)
                            return
                          }
                          // So inteiro: '1.5' nao vira 1 em silencio.
                          const n = lerQuantidade(raw)
                          if (n !== null && n >= 0) {
                            handleQuantityChange(selectedItem._uid!, n)
                          }
                        }}
                        onBlur={(e) => {
                          const n = lerQuantidade(e.target.value)
                          if (n === null || n < 1) {
                            handleQuantityChange(selectedItem._uid!, 1)
                          }
                        }}
                        className="w-20 text-center"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => handleQuantityChange(
                          selectedItem._uid!,
                          selectedItem.quantity + 1
                        )}
                      >
                        <Plus className="w-4 h-4" />
                      </Button>
                    </div>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-red-500 hover:text-red-600"
                    onClick={() => handleRemoveItem(selectedItem._uid!)}
                  >
                    Remover
                  </Button>
                </div>
              </div>
            )
          })}
          {selectedItems.length === 0 && (
            <div className="p-4 text-center text-gray-500">
              Nenhum item selecionado
            </div>
          )}
        </div>
      </div>

      <Button
        type="button"
        data-tour="confirmar-itens"
        className="w-full bg-primary-500 hover:bg-primary-600 text-white font-semibold"
        disabled={selectedItems.length === 0 || submitting}
        onClick={handleSubmit}
      >
        {submitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
        Confirmar Seleção
      </Button>

      {/* Patient Info Modal for Colchao Casca de Ovo */}
      <Dialog open={showPatientModal} onOpenChange={(open) => { setShowPatientModal(open); if (!open) setPatientError(null) }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Bed className="w-5 h-5 text-blue-600" />
              Dados do Paciente
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-gray-500 mb-2">
            Este item é individual por paciente. Para solicitar mais de um, adicione o item novamente para cada paciente diferente.
          </p>
          {ehCanula && (
            <label className="flex items-start gap-2 p-2 rounded-md border border-amber-300 bg-amber-50 text-sm text-amber-900 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={reserva}
                onChange={(e) => { setReserva(e.target.checked); setPatientError(null) }} />
              <span>Pedido de reserva, sem paciente (ex.: deixar de emergência, autorizado pela Diretoria Médica)</span>
            </label>
          )}
          {ehReserva ? (
            <div className="space-y-3">
              <div>
                <Label>Motivo da reserva *</Label>
                <Input autoFocus value={motivoReserva} onChange={(e) => setMotivoReserva(e.target.value)}
                  placeholder="Ex.: reserva p/ emergência no feriado, pedido da Diretoria Médica" className="mt-1 bg-white" />
              </div>
              <div>
                <Label>Médico que autorizou *</Label>
                <Input value={doctorName} onChange={(e) => setDoctorName(e.target.value)} placeholder="Nome do médico" className="mt-1 bg-white" />
              </div>
            </div>
          ) : (
          <div className="space-y-3">
            {!digitarManual && !registro && (
              <div>
                <Label>Paciente internado *</Label>
                <Input autoFocus value={buscaPaciente} onChange={(e) => setBuscaPaciente(e.target.value)}
                  placeholder="Busque pelo nome, leito (ex.: 34A) ou registro" className="mt-1 bg-white" />
                {internados === null && <p className="text-xs text-gray-500 mt-1">Carregando internados...</p>}
                {sugestoes.length > 0 && (
                  <div className="mt-1 border rounded-md divide-y max-h-56 overflow-y-auto bg-white">
                    {sugestoes.map((p) => (
                      <button type="button" key={p.registro} onClick={() => escolherInternado(p)}
                        className="w-full text-left px-3 py-2 hover:bg-blue-50 text-sm">
                        <span className="font-medium text-gray-900">{p.nome}</span>
                        <span className="block text-xs text-gray-500">
                          Leito {p.leito_label ?? '-'} · {p.posto ?? '-'} · Registro {p.registro}{p.isolamento ? ' · isolamento' : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {internados !== null && buscaPaciente.trim().length >= 2 && sugestoes.length === 0 && (
                  <p className="text-xs text-gray-500 mt-1">Nenhum internado encontrado com essa busca.</p>
                )}
                <button type="button" onClick={() => { setDigitarManual(true); setBuscaPaciente('') }}
                  className="mt-2 text-xs text-blue-700 underline">
                  Paciente não está na lista (digitar os dados)
                </button>
              </div>
            )}
            {registro && (
              <div className="p-3 bg-blue-50 border border-blue-200 rounded-md text-sm">
                <p className="font-semibold text-blue-900">{patientName}</p>
                <p className="text-blue-800 text-xs">Leito {patientBed || '-'} · {patientWard || '-'} · Registro {registro}</p>
                <button type="button" onClick={limparPaciente} className="mt-1 text-xs text-blue-700 underline">Trocar paciente</button>
              </div>
            )}
            {digitarManual && !registro && (
              <>
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                  Paciente digitado à mão (fora da lista de internados).{' '}
                  <button type="button" onClick={() => { setDigitarManual(false); limparPaciente() }} className="underline">Voltar para a lista</button>
                </p>
            <div>
              <Label>Nome do Paciente *</Label>
              <Input value={patientName} onChange={(e) => { setPatientName(e.target.value); if (patientError) setPatientError(null); setRecentes(null); setRecentesDoNome(''); setMotivoRepeticao('') }} placeholder="Nome completo do paciente" className="mt-1" />
            </div>
            <div>
              <Label>Leito *</Label>
              <Input value={patientBed} onChange={(e) => setPatientBed(e.target.value)} placeholder="Ex: 201, 302-A" className="mt-1" />
            </div>
            <div>
              <Label>{ehCanula ? 'Enfermaria / Posto *' : 'Posto *'}</Label>
              <Input value={patientWard} onChange={(e) => setPatientWard(e.target.value)} placeholder="Ex: Posto 1, Posto 2, UTI" className="mt-1" />
            </div>
              </>
            )}
            {ehCanula ? (
              <>
                <div>
                  <Label>Médico que solicitou *</Label>
                  <Input value={doctorName} onChange={(e) => setDoctorName(e.target.value)} placeholder="Nome do médico" className="mt-1" />
                </div>
                <div>
                  <Label>Fisioterapeuta *</Label>
                  <Input value={physioName} onChange={(e) => setPhysioName(e.target.value)} placeholder="Nome do(a) fisioterapeuta" className="mt-1" />
                </div>
              </>
            ) : (
              <div>
                <Label>Enfermeira de Plantão *</Label>
                <Input value={nurseName} onChange={(e) => setNurseName(e.target.value)} placeholder="Nome da enfermeira" className="mt-1" />
              </div>
            )}
          </div>
          )}
          {recentes && recentes.length > 0 && (
            <div className="mt-3 p-3 bg-red-50 border-2 border-red-300 rounded-md text-sm text-red-800 space-y-2">
              <p className="font-semibold">Atenção: pedido repetido em menos de 5 dias</p>
              <p>Este item já foi pedido para <strong>{patientName.trim()}</strong>:</p>
              <ul className="list-disc pl-5">
                {recentes.map((r) => (
                  <li key={r.request_number}>
                    #{r.request_number} em {new Date(r.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    {r.setor ? ` · ${r.setor}` : ''}{r.leito ? ` · leito ${r.leito}` : ''}{r.solicitante ? ` · ${r.solicitante}` : ''}
                  </li>
                ))}
              </ul>
              <div>
                <Label className="text-red-800">Motivo de pedir de novo *</Label>
                <textarea value={motivoRepeticao} onChange={(e) => { setMotivoRepeticao(e.target.value); if (patientError) setPatientError(null) }}
                  placeholder="Ex.: colchão danificado, paciente mudou de leito..." rows={2}
                  className="mt-1 w-full rounded-md border border-red-300 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-red-400" />
              </div>
              <p className="text-xs">O motivo fica registrado no pedido e aparece em destaque para quem aprova e atende.</p>
            </div>
          )}
          {patientError && (
            <div className="mt-3 p-3 bg-red-50 border border-red-200 rounded-md text-sm text-red-700">
              {patientError}
            </div>
          )}
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => { setShowPatientModal(false); setPatientError(null) }}>Cancelar</Button>
            <Button
              onClick={handleConfirmPatientItem}
              disabled={!pacienteCompleto || checandoRecente || (!!recentes && recentes.length > 0 && motivoRepeticao.trim().length < 5)}
              className="bg-primary-500 hover:bg-primary-600 text-white"
            >
              {checandoRecente ? 'Conferindo...' : recentes && recentes.length > 0 ? 'Adicionar com motivo' : 'Adicionar Item'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Justificativa Modal para itens de farmacia (exceto colchao) */}
    </div>
  )
}
