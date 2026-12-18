import { useState, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import {
  Search, Filter, Download, AlertCircle,
  Loader2, Package2, Pill, Building2, ArrowRightLeft,
  Calendar, Users, Activity, CheckCircle2,
  Clock, PlayCircle
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { format } from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { requestService } from '@/lib/services/requests'
import { useListaSolicitacoes, periodoParaFiltro } from '@/lib/utils/request-lista'
import { podeAtenderSolicitacao } from '@/lib/utils/request-scope'
import { getErrorMessage } from '@/lib/utils/error-messages'
import { RequestStatusBadge } from '@/components/request-status-badge'
import { getDepartmentName } from '@/lib/constants/departments'
import { useAuth } from '@/contexts/auth'
import { useModule } from '@/contexts/module'
import { ExportDialog } from '@/components/export-dialog'
import { PeriodFilterDialog } from '@/components/period-filter-dialog'
import { isWithinPeriod, getDefaultDateRange } from '@/lib/utils/date'
import type { Request } from '@/lib/services/requests'
import { formatRequestNumber } from '@/lib/utils/request'

export function RequestPending() {
  const navigate = useNavigate()
  const location = useLocation()
  const { user } = useAuth()
  const { activeModule, activeStock, homeModule } = useModule()

  // Derive the request type from the active module. Atendente não tem
  // activeModule, então usamos o path (/almox/*) para não vazar farmácia
  // para o perfil de almoxarifado. Fora do /almox mantém 'pharmacy'.
  const moduleRequestType =
    activeModule === 'almoxarifado' || location.pathname.startsWith('/almox')
      ? 'warehouse'
      : 'pharmacy'
  const [searchTerm, setSearchTerm] = useState('')
  const [activeTab, setActiveTab] = useState<'all' | 'pending' | 'approved' | 'pharmacy' | 'warehouse'>('all')
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [showPeriodDialog, setShowPeriodDialog] = useState(false)
  const [dateRange, setDateRange] = useState(getDefaultDateRange())

  // Pendentes + aprovadas (ainda nao em processamento), filtradas no banco e
  // atualizadas a cada 60s.
  const { requests, loading, erro: erroLista, recarregar } = useListaSolicitacoes({
    type: moduleRequestType,
    statuses: ['pending', 'approved'],
    ...periodoParaFiltro(dateRange),
  }, { atualizarCadaMs: 60000 })

  // Trava de duplo clique: o estado do React nao bloqueia o 2o clique no
  // mesmo tick, o ref sim.
  const iniciandoRef = useRef(false)
  const [aviso, setAviso] = useState<{ tipo: 'ok' | 'erro'; texto: string } | null>(null)
  const [iniciando, setIniciando] = useState<string | null>(null)
  const podeIniciar = (request: Request) =>
    !!user && (user.role === 'gestor' || user.role === 'administrador' || user.role === 'atendente') &&
    request.type === 'warehouse' && podeAtenderSolicitacao(homeModule, request.type)

  const handleStartProcessing = async (requestId: string) => {
    if (iniciandoRef.current) return
    iniciandoRef.current = true
    setIniciando(requestId)
    try {
      await requestService.startProcessing(requestId)
      setAviso({ tipo: 'ok', texto: 'Solicitação em processamento.' })
      await recarregar(true)
    } catch (error) {
      setAviso({ tipo: 'erro', texto: getErrorMessage(error) })
      await recarregar(true)
    } finally {
      iniciandoRef.current = false
      setIniciando(null)
    }
  }

  const getRequestStats = () => {
    const moduleFiltered = requests.filter(r => r.type === moduleRequestType)
    const total = moduleFiltered.length
    const pending = moduleFiltered.filter(r => r.status === 'pending').length
    const approved = moduleFiltered.filter(r => r.status === 'approved').length
    const pharmacy = moduleFiltered.filter(r => r.type === 'pharmacy').length
    const warehouse = moduleFiltered.filter(r => r.type === 'warehouse').length
    const urgent = moduleFiltered.filter(r => r.priority === 'high').length
    const today = moduleFiltered.filter(r => {
      const requestDate = new Date(r.created_at)
      const today = new Date()
      return requestDate.toDateString() === today.toDateString()
    }).length

    return { total, pending, approved, pharmacy, warehouse, urgent, today }
  }

  const handlePeriodFilter = (startDate: Date, endDate: Date) => {
    setDateRange({ startDate, endDate })
  }

  const filteredRequests = requests.filter(request => {
    const matchesSearch = searchTerm === '' ||
      request.requester?.full_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      request.request_items.some(item =>
        item.item.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        item.item.code.toLowerCase().includes(searchTerm.toLowerCase())
      )

    const matchesTab =
      activeTab === 'all' ||
      (activeTab === 'pending' && request.status === 'pending') ||
      (activeTab === 'approved' && request.status === 'approved') ||
      (activeTab === 'pharmacy' && request.type === 'pharmacy') ||
      (activeTab === 'warehouse' && request.type === 'warehouse')

    const matchesDate = isWithinPeriod(request.created_at, dateRange.startDate, dateRange.endDate)
    const matchesModule = request.type === moduleRequestType
    // Filtro por estoque de origem (satélite ativo).
    const matchesSourceStock =
      !activeStock || !request.source_location_id || request.source_location_id === activeStock.id

    return matchesSearch && matchesTab && matchesDate && matchesModule && matchesSourceStock
  })

  const renderRequestCard = (request: Request, index: number) => (
    <div 
      key={request.id} 
      className={`group p-6 transition-all ${
        index % 2 === 0
          ? 'bg-gradient-to-r from-primary-50/30 to-transparent hover:from-primary-50/50'
          : 'bg-gradient-to-r from-secondary-50/30 to-transparent hover:from-secondary-50/50'
      }`}
    >
      {/* Request Header */}
      <div className="flex justify-between items-start mb-6">
        <div className="space-y-3">
          {/* Request ID and Priority */}
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 px-3 py-1.5 bg-white rounded-lg border border-gray-200 shadow-sm">
              <span className="text-sm text-gray-500">Solicitação Nº</span>
              <span className="text-lg font-semibold text-gray-900">
                {request.request_number || formatRequestNumber(request.id)}
              </span>
            </div>
            <RequestStatusBadge status={request.status} />
            <span className={`px-2 py-0.5 text-xs font-medium rounded-full ${
              request.priority === 'high' ? 'text-red-600 bg-red-50' :
              request.priority === 'medium' ? 'text-yellow-600 bg-yellow-50' :
              'text-green-600 bg-green-50'
            }`}>
              {request.priority === 'high' ? 'Alta' :
               request.priority === 'medium' ? 'Média' : 'Baixa'}
            </span>
            <span className={`px-2 py-0.5 text-xs font-medium rounded-full ${
              request.type === 'pharmacy' 
                ? 'text-blue-600 bg-blue-50 border border-blue-200'
                : 'text-purple-600 bg-purple-50 border border-purple-200'
            }`}>
              {request.type === 'pharmacy' ? 'Farmácia' : 'Almoxarifado'}
            </span>
          </div>

          {/* Department and Requester Info */}
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-white border border-gray-200 shadow-sm">
              <Building2 className="w-4 h-4 text-gray-500" />
              <span className="text-xs text-gray-400 mr-1">Solicitante:</span>
              <span className="text-sm font-medium text-gray-700">
                {getDepartmentName(request.department)}
              </span>
            </div>
            {request.destination_department && (
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-blue-50 border border-blue-200 shadow-sm">
                <ArrowRightLeft className="w-4 h-4 text-blue-500" />
                <span className="text-xs text-blue-400 mr-1">Solicitado:</span>
                <span className="text-sm font-medium text-blue-700">
                  {getDepartmentName(request.destination_department)}
                </span>
              </div>
            )}
            <div className="flex items-center gap-2 text-gray-500">
              <Users className="w-4 h-4" />
              <span className="text-sm">{request.requester?.full_name}{request.requester?.funcao ? <span className="text-gray-400"> · {request.requester.funcao}</span> : null}</span>
            </div>
            <div className="flex items-center gap-2 text-gray-500">
              <Calendar className="w-4 h-4" />
              <span className="text-sm">
                {format(new Date(request.created_at), "dd 'de' MMMM', às' HH:mm", {
                  locale: ptBR,
                })}
              </span>
            </div>
            {request.comments.length > 0 && (
              <div className="flex items-center gap-1 text-gray-500">
                <AlertCircle className="w-4 h-4" />
                <span className="text-sm">{request.comments.length} comentário(s)</span>
              </div>
            )}
          </div>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={(e) => {
              e.stopPropagation()
              navigate(`/requests/${request.id}`)
            }}
          >
            Ver detalhes
          </Button>

          {/* Show Start Processing button for approved requests */}
          {request.status === 'approved' && podeIniciar(request) && (
            <Button
              size="sm"
              className="bg-blue-500 hover:bg-blue-600 text-white"
              disabled={iniciando !== null}
              onClick={(e) => {
                e.stopPropagation()
                handleStartProcessing(request.id)
              }}
            >
              {iniciando === request.id
                ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                : <PlayCircle className="w-4 h-4 mr-2" />}
              Iniciar Processamento
            </Button>
          )}
        </div>
      </div>

      {/* Request Items */}
      <div className="bg-white/80 backdrop-blur-sm rounded-lg p-4 shadow-sm">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {request.request_items.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between p-4 bg-white rounded-lg border border-gray-200 hover:border-primary-200 transition-colors"
            >
              <div>
                <p className="font-medium text-gray-900">{item.item.name}</p>
                <div className="flex items-center gap-2 mt-1">
                  <span className="px-2 py-0.5 text-xs font-medium rounded-full bg-gray-100 text-gray-600">
                    {item.item.code}
                  </span>
                  <span className="text-xs text-gray-500">{item.item.category}</span>
                </div>
              </div>
              <div className="text-right">
                <div className="flex flex-col items-end">
                  <span className="text-sm font-medium text-gray-900">
                    Qtd: {item.quantity}
                  </span>
                  {item.approved_quantity !== undefined && (
                    <span className="text-xs text-green-600 font-medium">
                      Aprovado: {item.approved_quantity}
                    </span>
                  )}
                </div>
                <span className={`px-2 py-0.5 text-xs font-medium rounded-full ${
                  item.status === 'available' 
                    ? 'bg-green-50 text-green-600 border border-green-200' 
                    : 'bg-yellow-50 text-yellow-600 border border-yellow-200'
                }`}>
                  {item.status === 'available' ? 'Disponível' : 'Estoque baixo'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center">
          <Loader2 className="w-8 h-8 text-primary-500 animate-spin mx-auto mb-4" />
          <p className="text-gray-500">Carregando solicitações...</p>
        </div>
      </div>
    )
  }

  const stats = getRequestStats()

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Pendências</h1>
            <p className="text-sm text-gray-500 mt-1">
              Solicitações aguardando análise ou processamento
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm">
              <Filter className="w-4 h-4 mr-2" />
              Filtros
            </Button>
            <Button 
              variant="outline" 
              size="sm"
              onClick={() => setShowPeriodDialog(true)}
            >
              <Calendar className="w-4 h-4 mr-2" />
              Período
            </Button>
            <Button 
              variant="outline" 
              size="sm"
              onClick={() => setShowExportDialog(true)}
            >
              <Download className="w-4 h-4 mr-2" />
              Exportar
            </Button>
          </div>
        </div>

        {/* Stats Grid */}
        <div className="grid grid-cols-2 md:grid-cols-6 gap-4 mb-6">
          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary-100 rounded-lg">
                <Activity className="w-5 h-5 text-primary-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Total</p>
                <p className="text-lg font-semibold text-gray-900">{stats.total}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-yellow-100 rounded-lg">
                <Clock className="w-5 h-5 text-yellow-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Pendentes</p>
                <p className="text-lg font-semibold text-gray-900">{stats.pending}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-green-100 rounded-lg">
                <CheckCircle2 className="w-5 h-5 text-green-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Aprovadas</p>
                <p className="text-lg font-semibold text-gray-900">{stats.approved}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-blue-100 rounded-lg">
                <Pill className="w-5 h-5 text-blue-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Farmácia</p>
                <p className="text-lg font-semibold text-gray-900">{stats.pharmacy}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-purple-100 rounded-lg">
                <Package2 className="w-5 h-5 text-purple-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Almoxarifado</p>
                <p className="text-lg font-semibold text-gray-900">{stats.warehouse}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-red-100 rounded-lg">
                <AlertCircle className="w-5 h-5 text-red-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Urgentes</p>
                <p className="text-lg font-semibold text-gray-900">{stats.urgent}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Search */}
        <div className="relative">
          <Search className="w-4 h-4 absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
          <Input
            placeholder="Buscar por nome, código..."
            className="pl-9"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>
      </div>

      {aviso && (
        <div className={`rounded-xl p-4 flex items-center justify-between gap-4 border ${aviso.tipo === 'erro' ? 'bg-red-50 border-red-200 text-red-700' : 'bg-green-50 border-green-200 text-green-700'}`}>
          <p className="text-sm">{aviso.texto}</p>
          <button className="text-xs underline" onClick={() => setAviso(null)}>Fechar</button>
        </div>
      )}

      {erroLista && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center justify-between gap-4">
          <p className="text-sm text-red-700">{erroLista}</p>
          <Button variant="outline" size="sm" onClick={() => recarregar()}>Tentar de novo</Button>
        </div>
      )}

      {/* Requests List */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100">
        <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as typeof activeTab)}>
          <div className="p-6 border-b border-gray-100">
            <TabsList className="grid grid-cols-5 gap-4">
              <TabsTrigger value="all" className="flex items-center gap-2">
                <Activity className="w-4 h-4" />
                Todas ({stats.total})
              </TabsTrigger>
              <TabsTrigger value="pending" className="flex items-center gap-2">
                <Clock className="w-4 h-4" />
                Pendentes ({stats.pending})
              </TabsTrigger>
              <TabsTrigger value="approved" className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4" />
                Aprovadas ({stats.approved})
              </TabsTrigger>
              <TabsTrigger value="pharmacy" className="flex items-center gap-2">
                <Pill className="w-4 h-4" />
                Farmácia ({stats.pharmacy})
              </TabsTrigger>
              <TabsTrigger value="warehouse" className="flex items-center gap-2">
                <Package2 className="w-4 h-4" />
                Almoxarifado ({stats.warehouse})
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="all" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação pendente</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="pending" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.filter(r => r.status === 'pending').length > 0 ? (
                filteredRequests.filter(r => r.status === 'pending').map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação pendente</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="approved" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.filter(r => r.status === 'approved').length > 0 ? (
                filteredRequests.filter(r => r.status === 'approved').map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação aprovada aguardando processamento</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="pharmacy" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.filter(r => r.type === 'pharmacy').length > 0 ? (
                filteredRequests.filter(r => r.type === 'pharmacy').map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação de farmácia pendente</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="warehouse" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.filter(r => r.type === 'warehouse').length > 0 ? (
                filteredRequests.filter(r => r.type === 'warehouse').map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação de almoxarifado pendente</p>
                </div>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </div>

      {/* Dialogs */}
      <PeriodFilterDialog
        open={showPeriodDialog}
        onOpenChange={setShowPeriodDialog}
        onFilter={handlePeriodFilter}
        defaultStartDate={dateRange.startDate}
        defaultEndDate={dateRange.endDate ?? new Date()}
      />

      <ExportDialog
        open={showExportDialog}
        onOpenChange={setShowExportDialog}
        requests={filteredRequests}
        defaultFilename={`solicitacoes_pendentes_${format(new Date(), 'dd-MM-yyyy')}`}
      />
    </div>
  )
}