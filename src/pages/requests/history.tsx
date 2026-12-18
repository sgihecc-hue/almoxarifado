import { useState, useEffect } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { 
  Search, Filter, Download, AlertCircle, 
  Loader2, Package2, Pill, Building2, ArrowRightLeft,
  Calendar, Users, Activity, CheckCircle2,
  XCircle, Ban
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { format } from 'date-fns'
import { ptBR } from 'date-fns/locale'
import { useListaSolicitacoes, periodoParaFiltro } from '@/lib/utils/request-lista'
import { RequestStatusBadge } from '@/components/request-status-badge'
import { getDepartmentName } from '@/lib/constants/departments'
import { ExportDialog } from '@/components/export-dialog'
import { PeriodFilterDialog } from '@/components/period-filter-dialog'
import { isWithinPeriod, getDefaultDateRange } from '@/lib/utils/date'
import type { Request, RequestType } from '@/lib/services/requests'
import { formatRequestNumber } from '@/lib/utils/request'
import { useModule } from '@/contexts/module'

export function RequestHistory() {
  const navigate = useNavigate()
  const location = useLocation()
  const { activeStock } = useModule()
  const [searchTerm, setSearchTerm] = useState('')
  const [activeTab, setActiveTab] = useState<'all' | 'approved' | 'rejected' | 'cancelled'>('all')
  // Default do tipo vem do path: no almox (/almox/*) começa em 'warehouse'
  // para não mostrar farmácia ao perfil de almoxarifado (atendente não tem
  // activeModule). Fora do /almox mantém 'pharmacy'.
  const [requestType, setRequestType] = useState<RequestType>(
    location.pathname.startsWith('/almox') ? 'warehouse' : 'pharmacy'
  )
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [showPeriodDialog, setShowPeriodDialog] = useState(false)
  const [dateRange, setDateRange] = useState(getDefaultDateRange())

  // Filtro no banco. 'delivered' entra: pedido da farmacia entregue que
  // aguarda a confirmacao do setor sumia do Historico.
  const { requests, loading, erro: erroLista, recarregar } = useListaSolicitacoes({
    type: requestType,
    statuses: ['approved', 'delivered', 'rejected', 'cancelled', 'completed'],
    ...periodoParaFiltro(dateRange),
  })

  const getRequestStats = () => {
    const filteredByType = requests.filter(r => r.type === requestType)
    const total = filteredByType.length
    const approved = filteredByType.filter(r => r.status === 'approved').length
    const rejected = filteredByType.filter(r => r.status === 'rejected').length
    const cancelled = filteredByType.filter(r => r.status === 'cancelled').length
    const completed = filteredByType.filter(r => r.status === 'completed').length

    return { total, approved, rejected, cancelled, completed }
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
    
    const matchesTab = activeTab === 'all' || request.status === activeTab
    const matchesDate = isWithinPeriod(request.created_at, dateRange.startDate, dateRange.endDate)
    const matchesType = request.type === requestType
    // Filtro por estoque de origem (satélite ativo).
    const matchesSourceStock =
      !activeStock || !request.source_location_id || request.source_location_id === activeStock.id

    return matchesSearch && matchesTab && matchesDate && matchesType && matchesSourceStock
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
            onClick={() => navigate(`/requests/${request.id}`)}
          >
            Ver detalhes
          </Button>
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
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-gray-900">
                    Qtd: {item.quantity}
                  </span>
                  {item.approved_quantity && (
                    <span className="text-xs text-gray-500">
                      (Aprovado: {item.approved_quantity})
                    </span>
                  )}
                </div>
                <span className={`px-2 py-0.5 text-xs font-medium rounded-full ${
                  item.status === 'available' 
                    ? 'bg-green-50 text-green-600' 
                    : 'bg-yellow-50 text-yellow-600'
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
            <h1 className="text-2xl font-bold text-gray-900">Histórico</h1>
            <p className="text-sm text-gray-500 mt-1">
              Histórico completo de solicitações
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

        {/* Request Type Selection */}
        <div className="grid grid-cols-2 gap-4 mb-6">
          <button
            className={`p-4 rounded-lg border-2 transition-all ${
              requestType === 'pharmacy'
                ? 'border-blue-500 bg-blue-50 shadow-lg'
                : 'border-gray-200 hover:border-blue-200 hover:bg-gray-50'
            }`}
            onClick={() => setRequestType('pharmacy')}
          >
            <div className="flex items-center gap-3">
              <div className={`p-2 rounded-lg ${
                requestType === 'pharmacy' ? 'bg-blue-100' : 'bg-gray-100'
              }`}>
                <Pill className={`w-5 h-5 ${
                  requestType === 'pharmacy' ? 'text-blue-600' : 'text-gray-500'
                }`} />
              </div>
              <div className="text-left">
                <p className="font-medium text-gray-900">Farmácia</p>
                <p className="text-sm text-gray-500">
                  {requests.filter(r => r.type === 'pharmacy').length} solicitações
                </p>
              </div>
            </div>
          </button>

          <button
            className={`p-4 rounded-lg border-2 transition-all ${
              requestType === 'warehouse'
                ? 'border-purple-500 bg-purple-50 shadow-lg'
                : 'border-gray-200 hover:border-purple-200 hover:bg-gray-50'
            }`}
            onClick={() => setRequestType('warehouse')}
          >
            <div className="flex items-center gap-3">
              <div className={`p-2 rounded-lg ${
                requestType === 'warehouse' ? 'bg-purple-100' : 'bg-gray-100'
              }`}>
                <Package2 className={`w-5 h-5 ${
                  requestType === 'warehouse' ? 'text-purple-600' : 'text-gray-500'
                }`} />
              </div>
              <div className="text-left">
                <p className="font-medium text-gray-900">Almoxarifado</p>
                <p className="text-sm text-gray-500">
                  {requests.filter(r => r.type === 'warehouse').length} solicitações
                </p>
              </div>
            </div>
          </button>
        </div>

        {/* Stats Grid */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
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
              <div className="p-2 bg-red-100 rounded-lg">
                <XCircle className="w-5 h-5 text-red-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Rejeitadas</p>
                <p className="text-lg font-semibold text-gray-900">{stats.rejected}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-emerald-100 rounded-lg">
                <CheckCircle2 className="w-5 h-5 text-emerald-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Concluídas</p>
                <p className="text-lg font-semibold text-gray-900">{stats.completed}</p>
              </div>
            </div>
          </div>

          <div className="bg-gray-50 p-4 rounded-lg">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-gray-100 rounded-lg">
                <Ban className="w-5 h-5 text-gray-600" />
              </div>
              <div>
                <p className="text-sm text-gray-500">Canceladas</p>
                <p className="text-lg font-semibold text-gray-900">{stats.cancelled}</p>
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
            <TabsList className="grid grid-cols-4 gap-4">
              <TabsTrigger value="all" className="flex items-center gap-2">
                <Activity className="w-4 h-4" />
                Todas ({stats.total})
              </TabsTrigger>
              <TabsTrigger value="approved" className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4" />
                Aprovadas ({stats.approved})
              </TabsTrigger>
              <TabsTrigger value="rejected" className="flex items-center gap-2">
                <XCircle className="w-4 h-4" />
                Rejeitadas ({stats.rejected})
              </TabsTrigger>
              <TabsTrigger value="cancelled" className="flex items-center gap-2">
                <Ban className="w-4 h-4" />
                Canceladas ({stats.cancelled})
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="all" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação encontrada</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="approved" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação aprovada</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="rejected" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação rejeitada</p>
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="cancelled" className="p-0">
            <div className="divide-y divide-gray-100">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((request, index) => renderRequestCard(request, index))
              ) : (
                <div className="p-8 text-center">
                  <p className="text-gray-500">Nenhuma solicitação cancelada</p>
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
        defaultFilename={`historico_solicitacoes_${format(new Date(), 'dd-MM-yyyy')}`}
      />
    </div>
  )
}