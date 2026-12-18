import { useState, useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { format } from 'date-fns'
import { departmentsService } from '@/lib/services/departments'
import { useAuth } from '@/contexts/auth'
import { useModule } from '@/contexts/module'
import { departmentBelongsToStock, PHARMACY_STOCKS, SAT_T_DEPARTMENT_ID, SAT_T_STOCK_ID } from '@/lib/constants/stock-locations'
import type { Department } from '@/lib/types/departments'

const detailsSchema = z.object({
  department: z.string().min(1, 'Setor do usuário é obrigatório'),
  requesting_department: z.string().min(1, 'Setor solicitante é obrigatório'),
  destination_department: z.string().min(1, 'Setor solicitado é obrigatório'),
  priority: z.enum(['low', 'medium', 'high']),
  // Justificativa não é mais obrigatória — qualquer item entra na solicitação sem ela.
  justification_option: z.string().optional(),
  requestDate: z.string(),
})

export type RequestDetails = z.infer<typeof detailsSchema>

interface RequestDetailsProps {
  onSubmit: (data: RequestDetails) => void
  defaultValues?: Partial<RequestDetails>
  requestType?: 'warehouse' | 'pharmacy' | null
  // Enfermagem: Setor Solicitante so os 3 postos, Setor Solicitado so as 3 satelites.
  ehEnfermagem?: boolean
}

export function RequestDetails({ onSubmit, defaultValues, requestType, ehEnfermagem = false }: RequestDetailsProps) {
  const { user } = useAuth()
  const { activeStock, activeModule } = useModule()
  // Fluxo novo (farmacia): quando o user tem estoque ativo na farmacia,
  // o SETOR SOLICITANTE fica travado no setor correspondente a esse
  // estoque (SAT_1/SAT_2/SAT_T/CAF). O SETOR SOLICITADO vira dropdown
  // restrito por origem. Fora da farmacia (modulo almox), mantem o
  // fluxo antigo (dropdown livre pra solicitante, regras antigas pro
  // solicitado).
  const isPharmacyFlow = requestType === 'pharmacy' && activeModule === 'farmacia' && !!activeStock
  const [loading, setLoading] = useState(true)
  const [userDepartment, setUserDepartment] = useState<Department | null>(null)
  const [allDepartments, setAllDepartments] = useState<Department[]>([])
  const [loadingUserDepartment, setLoadingUserDepartment] = useState(true)
  const [warehouseDepartment, setWarehouseDepartment] = useState<Department | null>(null)
  const [cafDepartment, setCafDepartment] = useState<Department | null>(null)
  const [lockedDestination, setLockedDestination] = useState<Department | null>(null)
  // Pedido de farmacia feito por quem nao e da farmacia (posto, RH...): o setor
  // solicitante e quem RECEBE, entao as farmacias saem dessa lista — escolher
  // "Satelite Terreo" ali caia na regra antiga (destino Almoxarifado e lista de
  // medicamento). A farmacia que atende se escolhe no Setor Solicitado.
  const escondeFarmaciasSolicitante = requestType === 'pharmacy' && !isPharmacyFlow &&
    !PHARMACY_STOCKS.some((st) => departmentBelongsToStock(userDepartment?.name, st))
  const restricaoEnfermagem = ehEnfermagem && requestType === 'pharmacy' && !isPharmacyFlow
  const ehPosto = (d: Department) => d.name.trim().toLowerCase().startsWith('posto ')
  const ehSatelite = (d: Department) => /^farm[aá]cia sat[eé]lite/i.test(d.name.trim())

  const { register, handleSubmit, setValue, getValues, watch, formState: { errors }, reset } = useForm<RequestDetails>({
    resolver: zodResolver(detailsSchema),
    defaultValues: {
      priority: 'medium',
      requestDate: format(new Date(), 'yyyy-MM-dd'),
      ...defaultValues,
    },
  })

  // Pharmacy flow: pre-preenche solicitante (fixo no setor do activeStock)
  // e — quando o CAF ou SAT_T sao a origem — ja pre-preenche solicitado
  // no Almoxarifado (que fica fixo tambem, sem dropdown).
  useEffect(() => {
    if (!isPharmacyFlow || allDepartments.length === 0 || !activeStock) return
    const solicitanteDept = allDepartments.find((d) => departmentBelongsToStock(d.name, activeStock))
    if (solicitanteDept) {
      setValue('requesting_department', solicitanteDept.id, { shouldValidate: true })
    }
    // Apenas SAT_T (materiais) pede pra Almox fixo. CAF e satelites (1/2)
    // sao dropdown restrito por origem — nao pre-seta destino aqui.
    if (activeStock.code === 'SAT_T' && warehouseDepartment) {
      setValue('destination_department', warehouseDepartment.id, { shouldValidate: true })
    }
  }, [isPharmacyFlow, activeStock, allDepartments, warehouseDepartment, setValue])

  // Trava ou filtra o setor solicitado conforme o setor solicitante selecionado
  const watchedRequestingDept = watch('requesting_department')
  useEffect(() => {
    // No fluxo pharmacy, o solicitado ja e resolvido pelo useEffect acima
    // + pela regra inline no JSX. Nao interfere aqui.
    if (isPharmacyFlow) return
    if (!watchedRequestingDept || requestType === 'warehouse') return

    const selected = allDepartments.find(d => d.id === watchedRequestingDept)
    if (!selected) return

    const nameLower = selected.name.toLowerCase()

    if (nameLower.includes('satélite térreo') || nameLower.includes('satelite terreo')) {
      // Térreo → trava em Almoxarifado
      if (warehouseDepartment) {
        setValue('destination_department', warehouseDepartment.id, { shouldValidate: true })
        setLockedDestination(warehouseDepartment)
      }
    } else if (nameLower.includes('satélite') || nameLower.includes('satelite')) {
      // 1º ou 2º Andar → libera com opções restritas (CAF + o outro satélite)
      setValue('destination_department', '', { shouldValidate: false })
      setLockedDestination(null)
    } else {
      // Outros setores → libera o select completo
      setValue('destination_department', '', { shouldValidate: false })
      setLockedDestination(null)
    }
  }, [watchedRequestingDept, allDepartments, warehouseDepartment, cafDepartment, requestType, setValue])

  // Pedido de material: setor cujo estoque padrao e o SAT_T (os postos) e atendido
  // pela Satelite Terreo, entao o setor solicitado e ela, nao o Almoxarifado
  // (o pedido ja saia do SAT_T, so o destino mostrava Almoxarifado — Rafaela 04/11).
  const destinoMaterial = (deptId?: string): Department | null => {
    const d = allDepartments.find((x) => x.id === deptId) as (Department & { default_warehouse_location_id?: string | null }) | undefined
    if (d?.default_warehouse_location_id === SAT_T_STOCK_ID) {
      return allDepartments.find((x) => x.id === SAT_T_DEPARTMENT_ID) ?? warehouseDepartment
    }
    return warehouseDepartment
  }
  useEffect(() => {
    if (requestType !== 'warehouse' || allDepartments.length === 0) return
    const destino = destinoMaterial(watchedRequestingDept)
    // Posto pode escolher o Almoxarifado (material de maior controle/custo, Rafaela 05/11).
    const atual = getValues('destination_department')
    if (destino?.id === SAT_T_DEPARTMENT_ID && warehouseDepartment && atual === warehouseDepartment.id) return
    if (destino) setValue('destination_department', destino.id, { shouldValidate: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestType, watchedRequestingDept, allDepartments, warehouseDepartment, setValue])

  useEffect(() => {
    loadUserDepartment()
  }, [])

  // Sincroniza com defaultValues quando muda (ex: rascunho carregado depois)
  useEffect(() => {
    if (defaultValues && Object.keys(defaultValues).length > 0) {
      reset({
        priority: 'medium',
        requestDate: format(new Date(), 'yyyy-MM-dd'),
        ...defaultValues,
      })
    }
  }, [defaultValues, reset])

  async function loadUserDepartment() {
    try {
      setLoading(true)
      setLoadingUserDepartment(true)

      const departments = await departmentsService.getAll()
      setAllDepartments(departments)

      // Identifica o departamento almoxarifado
      const warehouseDept = departments.find(d =>
        d.name.toLowerCase().includes('almoxarifado')
      ) || null
      setWarehouseDepartment(warehouseDept)

      // Identifica o CAF
      const cafDept = departments.find(d =>
        d.name.toLowerCase().includes('caf')
      ) || null
      setCafDepartment(cafDept)

      // Se for pedido de almoxarifado, trava o setor solicitado automaticamente
      if (requestType === 'warehouse' && warehouseDept) {
        setValue('destination_department', warehouseDept.id, { shouldValidate: true })
      }

      if (!user?.department_id) {
        setUserDepartment(null)
        return
      }

      const department = departments.find(d => d.id === user.department_id)

      if (department) {
        setUserDepartment(department)
        setValue('department', department.id, { shouldValidate: true })
      } else {
        setUserDepartment(null)
      }
    } catch (error) {
      console.error('Error loading user department:', error)
      setUserDepartment(null)
    } finally {
      setLoading(false)
      setLoadingUserDepartment(false)
    }
  }

  if (loading || loadingUserDepartment) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-center">
          <div className="w-8 h-8 border-4 border-primary-500 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-gray-500">Carregando informações do usuário...</p>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <form id="requestDetailsForm" onSubmit={handleSubmit(onSubmit)} className="grid grid-cols-1 md:grid-cols-2 gap-x-4 gap-y-3">
        {/* Request Date */}
        <div className="space-y-2">
          <Label htmlFor="requestDate">Data da Solicitação</Label>
          <Input
            type="date"
            id="requestDate"
            {...register('requestDate')}
            disabled
            className="bg-gray-50 cursor-not-allowed"
          />
        </div>



        {/* Setor do Usuário (read-only) */}
        <div className="space-y-2">
          <Label htmlFor="department">Setor do Usuário</Label>
          <input
            type="hidden"
            {...register('department')}
          />

          {userDepartment ? (
            <div className="px-3 py-2 bg-primary-50 rounded-lg border border-primary-200">
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-medium text-primary-900">{userDepartment.name}</p>
                  {userDepartment.description && (
                    <p className="text-sm text-primary-700">{userDepartment.description}</p>
                  )}
                </div>
                <span className="px-2 py-1 text-xs font-medium rounded-full bg-primary-100 text-primary-600">
                  Seu Setor
                </span>
              </div>
            </div>
          ) : (
            <div className="p-4 bg-red-50 rounded-lg border border-red-200">
              <div className="space-y-2">
                <p className="text-sm font-medium text-red-800">
                  Departamento não encontrado
                </p>
                <p className="text-sm text-red-700">
                  Seu usuário não possui um departamento associado ou o departamento não foi encontrado.
                  Entre em contato com o administrador para configurar seu departamento.
                </p>
              </div>
            </div>
          )}

          {errors.department && (
            <p className="text-sm text-red-500 mt-1">{errors.department.message}</p>
          )}
        </div>

        {/* Setor Solicitante — onde o pedido será entregue.
            Farmacia: fixo no setor correspondente ao estoque ativo (badge).
            Almox / sem modulo: dropdown livre (SAT_2 tambem liberado). */}
        <div className="space-y-2" data-tour="solicitante">
          <Label htmlFor="requesting_department">
            Setor Solicitante
            <span className="ml-1 text-xs font-normal text-gray-500">(Setor onde o pedido será entregue)</span>
          </Label>
          {isPharmacyFlow ? (
            (() => {
              const dept = allDepartments.find((d) => departmentBelongsToStock(d.name, activeStock!))
              return (
                <>
                  <input type="hidden" {...register('requesting_department')} />
                  <div className="px-3 py-2 bg-primary-50 rounded-lg border border-primary-200">
                    <div className="flex items-center justify-between">
                      <p className="font-medium text-primary-900">{dept?.name ?? activeStock?.name}</p>
                      <span className="px-2 py-1 text-xs font-medium rounded-full bg-primary-100 text-primary-600">Seu Estoque</span>
                    </div>
                  </div>
                </>
              )
            })()
          ) : (
            <select
              id="requesting_department"
              {...register('requesting_department')}
              className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
            >
              <option value="">Selecione o setor solicitante...</option>
              {allDepartments.filter(dept => restricaoEnfermagem ? ehPosto(dept) : (!escondeFarmaciasSolicitante || !PHARMACY_STOCKS.some((st) => departmentBelongsToStock(dept.name, st)))).map(dept => (
                <option key={dept.id} value={dept.id}>
                  {dept.name}
                </option>
              ))}
            </select>
          )}
          {errors.requesting_department && (
            <p className="text-sm text-red-500 mt-1">{errors.requesting_department.message}</p>
          )}
        </div>

        {/* Setor Solicitado — quem fará a entrega */}
        <div className="space-y-2" data-tour="solicitado">
          <Label htmlFor="destination_department">
            Setor Solicitado
            <span className="ml-1 text-xs font-normal text-gray-500">(Setor que fará a entrega do pedido)</span>
          </Label>
          {(() => {
            // --- Fluxo FARMACIA (activeStock definido) ---
            // Matriz: CAF -> Almox (fixo); SAT_1 -> [CAF, SAT_2, Almox];
            //         SAT_2 -> [CAF, SAT_1, Almox]; SAT_T -> Almox (fixo).
            if (isPharmacyFlow && activeStock) {
              const code = activeStock.code
              // Encontra os deptos alvo
              const findByStockCode = (targetCode: string) => {
                const stockName: Record<string, string> = {
                  CAF:   'CAF',
                  SAT_1: 'Farmácia Satélite 1º Andar',
                  SAT_2: 'Farmácia Satélite 2º Andar',
                  SAT_T: 'Farmácia Satélite Térreo',
                }
                const target = stockName[targetCode]
                if (!target) return null
                if (targetCode === 'CAF') {
                  return allDepartments.find((d) => d.name.toLowerCase().startsWith('caf')) ?? null
                }
                return allDepartments.find((d) => d.name === target) ?? null
              }

              // SAT_T (materiais) pede pra Almox — fixo
              if (code === 'SAT_T' && warehouseDepartment) {
                return (
                  <>
                    <input type="hidden" {...register('destination_department')} />
                    <div className="px-3 py-2 bg-primary-50 rounded-lg border border-primary-200">
                      <div className="flex items-center justify-between">
                        <p className="font-medium text-primary-900">{warehouseDepartment.name}</p>
                        <span className="px-2 py-1 text-xs font-medium rounded-full bg-primary-100 text-primary-600">Fixo</span>
                      </div>
                    </div>
                  </>
                )
              }
              // Almoxarifado NAO eh opcao em farmacia — pedido de material
              // eh feito pela aba almox, nao aqui. Matriz:
              // CAF  -> [SAT_1, SAT_2]
              // SAT_1 -> [CAF, SAT_2]
              // SAT_2 -> [CAF, SAT_1]
              if (code === 'CAF') {
                const options = [findByStockCode('SAT_1'), findByStockCode('SAT_2')].filter(Boolean) as Department[]
                return (
                  <select
                    id="destination_department"
                    {...register('destination_department')}
                    className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                  >
                    <option value="">Selecione o setor solicitado...</option>
                    {options.map((dept) => (
                      <option key={dept.id} value={dept.id}>{dept.name}</option>
                    ))}
                  </select>
                )
              }
              if (code === 'SAT_1' || code === 'SAT_2') {
                const outroSat = code === 'SAT_1' ? findByStockCode('SAT_2') : findByStockCode('SAT_1')
                const options = [cafDepartment, outroSat].filter(Boolean) as Department[]
                return (
                  <select
                    id="destination_department"
                    {...register('destination_department')}
                    className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                  >
                    <option value="">Selecione o setor solicitado...</option>
                    {options.map((dept) => (
                      <option key={dept.id} value={dept.id}>{dept.name}</option>
                    ))}
                  </select>
                )
              }
              // Fallback (nao deveria cair aqui) — libera tudo
            }

            const selectedDept = allDepartments.find(d => d.id === watchedRequestingDept)
            const selectedName = selectedDept?.name.toLowerCase() ?? ''
            const isSatelite1 = selectedName.includes('satélite 1') || selectedName.includes('satelite 1')
            const isSatelite2 = selectedName.includes('satélite 2') || selectedName.includes('satelite 2')
            const isAndar = (selectedName.includes('satélite') || selectedName.includes('satelite')) &&
              (isSatelite1 || isSatelite2 || selectedName.includes('andar'))
            const isTerreo = selectedName.includes('satélite térreo') || selectedName.includes('satelite terreo')

            if (requestType === 'warehouse' && warehouseDepartment &&
                destinoMaterial(watchedRequestingDept)?.id === SAT_T_DEPARTMENT_ID) {
              const satT = destinoMaterial(watchedRequestingDept)!
              return (
                <select
                  id="destination_department"
                  {...register('destination_department')}
                  className="w-full rounded-md border border-gray-300 px-3 py-2"
                >
                  <option value={satT.id}>{satT.name}</option>
                  <option value={warehouseDepartment.id}>{warehouseDepartment.name} (material de maior controle)</option>
                </select>
              )
            }

            if (requestType === 'warehouse' && warehouseDepartment) {
              return (
                <>
                  <input type="hidden" {...register('destination_department')} />
                  <div className="px-3 py-2 bg-primary-50 rounded-lg border border-primary-200">
                    <div className="flex items-center justify-between">
                      <p className="font-medium text-primary-900">{(destinoMaterial(watchedRequestingDept) ?? warehouseDepartment).name}</p>
                      <span className="px-2 py-1 text-xs font-medium rounded-full bg-primary-100 text-primary-600">Fixo</span>
                    </div>
                  </div>
                </>
              )
            }

            if (isTerreo && lockedDestination) {
              return (
                <>
                  <input type="hidden" {...register('destination_department')} />
                  <div className="px-3 py-2 bg-primary-50 rounded-lg border border-primary-200">
                    <div className="flex items-center justify-between">
                      <p className="font-medium text-primary-900">{lockedDestination.name}</p>
                      <span className="px-2 py-1 text-xs font-medium rounded-full bg-primary-100 text-primary-600">Fixo</span>
                    </div>
                  </div>
                </>
              )
            }

            if (isAndar && !isTerreo) {
              // Satélite 1º → pode escolher CAF ou Satélite 2º
              // Satélite 2º → pode escolher CAF ou Satélite 1º
              const allowedOptions = allDepartments.filter(d => {
                const n = d.name.toLowerCase()
                const isCAF = n.includes('caf')
                const isSat1 = n.includes('satélite 1') || n.includes('satelite 1')
                const isSat2 = n.includes('satélite 2') || n.includes('satelite 2')
                if (isSatelite1) return isCAF || isSat2
                if (isSatelite2) return isCAF || isSat1
                return isCAF || isSat1 || isSat2
              })
              return (
                <select
                  id="destination_department"
                  {...register('destination_department')}
                  className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                >
                  <option value="">Selecione o setor solicitado...</option>
                  {allowedOptions.map(dept => (
                    <option key={dept.id} value={dept.id}>{dept.name}</option>
                  ))}
                </select>
              )
            }

            // Pedido de farmacia feito por outro setor (posto, RH...): escolhe
            // QUAL farmacia atende — CAF, Sat 1, Sat 2 ou Sat Terreo (Rafaela 04/11).
            // O estoque de saida vem do setor solicitado (trigger no banco).
            if (requestType === 'pharmacy') {
              const farmacias = PHARMACY_STOCKS
                .map((st) => allDepartments.find((d) => departmentBelongsToStock(d.name, st)))
                .filter((d): d is Department => !!d && d.id !== watchedRequestingDept)
                .filter((d) => !restricaoEnfermagem || ehSatelite(d))
              return (
                <select
                  id="destination_department"
                  {...register('destination_department')}
                  className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
                >
                  <option value="">Selecione a farmácia...</option>
                  {farmacias.map(dept => (
                    <option key={dept.id} value={dept.id}>{dept.name}</option>
                  ))}
                </select>
              )
            }

            return (
              <select
                id="destination_department"
                {...register('destination_department')}
                className="w-full h-10 px-3 py-2 border border-gray-300 rounded-lg bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500"
              >
                <option value="">Selecione o setor solicitado...</option>
                {allDepartments.map(dept => (
                  <option key={dept.id} value={dept.id}>{dept.name}</option>
                ))}
              </select>
            )
          })()}
          {errors.destination_department && (
            <p className="text-sm text-red-500 mt-1">{errors.destination_department.message}</p>
          )}
        </div>

        {/* Priority Selection */}
        <div className="space-y-2 md:col-span-2" data-tour="prioridade">
          <Label>Prioridade</Label>
          <div className="grid grid-cols-3 gap-4">
            <div className="relative">
              <input
                type="radio"
                {...register('priority')}
                value="low"
                id="priority-low"
                className="peer sr-only"
              />
              <label
                htmlFor="priority-low"
                className="flex items-center justify-center p-2 border-2 rounded-lg cursor-pointer transition-all peer-checked:border-green-500 peer-checked:bg-green-50 hover:bg-gray-50"
              >
                <span className="font-medium text-sm">Baixa</span>
              </label>
            </div>
            <div className="relative">
              <input
                type="radio"
                {...register('priority')}
                value="medium"
                id="priority-medium"
                className="peer sr-only"
              />
              <label
                htmlFor="priority-medium"
                className="flex items-center justify-center p-2 border-2 rounded-lg cursor-pointer transition-all peer-checked:border-yellow-500 peer-checked:bg-yellow-50 hover:bg-gray-50"
              >
                <span className="font-medium text-sm">Média</span>
              </label>
            </div>
            <div className="relative">
              <input
                type="radio"
                {...register('priority')}
                value="high"
                id="priority-high"
                className="peer sr-only"
              />
              <label
                htmlFor="priority-high"
                className="flex items-center justify-center p-2 border-2 rounded-lg cursor-pointer transition-all peer-checked:border-red-500 peer-checked:bg-red-50 hover:bg-gray-50"
              >
                <span className="font-medium text-sm">Alta</span>
              </label>
            </div>
          </div>
          {errors.priority && (
            <p className="text-sm text-red-500">{errors.priority.message}</p>
          )}
        </div>
      </form>

      {/* Submit Button */}
      <Button
        type="submit"
        data-tour="proximo-detalhes"
        form="requestDetailsForm"
        className="w-full bg-primary-500 hover:bg-primary-600 text-white"
        disabled={!userDepartment}
      >
        Próximo
      </Button>
    </div>
  )
}
