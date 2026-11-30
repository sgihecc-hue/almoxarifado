// =====================================================================
// Itens a Vencer
// Secao A: proximos de vencer (view v_itens_a_vencer) com color coding
// Secao B: vencidos a baixar (view expiring_to_writeoff) com baixa em massa
// =====================================================================

import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useTheme } from '@/contexts/theme'
import { useAuth } from '@/contexts/auth'
import { useModule } from '@/contexts/module'
import { ArrowLeft, AlertCircle, Loader2, CalendarX, Check, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { stockService } from '@/lib/services/stock'
import { getErrorMessage } from '@/lib/utils/error-messages'
import { dataBR } from '@/lib/utils/seguro'
import type { ExpiryColorBand, ExpiringAlertRow, ExpiringToWriteoffRow } from '@/lib/types/stock'

const RESOLVE_ROLES = new Set(['pharmacist', 'gestor', 'administrador'])

export function VencimentosABaixar() {
  const navigate = useNavigate()
  const location = useLocation()
  const { activeModule } = useModule()
  const { user } = useAuth()
  const { mode } = useTheme()

  // A view v_itens_a_vencer JUNTA os dois modulos (pharmacy + warehouse).
  // Sem filtro, material do almoxarifado aparecia na tela da farmacia (e
  // vice-versa). O modulo vem do contexto; o path /almox/* serve de reforco
  // pra quem nao tem modulo ativo.
  const isWarehouse = activeModule === 'almoxarifado' || location.pathname.startsWith('/almox')
  const itemType: 'pharmacy' | 'warehouse' = isWarehouse ? 'warehouse' : 'pharmacy'
  const moduloLabel = isWarehouse ? 'Almoxarifado' : 'Farmácia'

  const canResolve = !!user?.role && RESOLVE_ROLES.has(user.role)
  const allowedWriteoffRoles = new Set(['admin', 'manager', 'administrador', 'gestor', 'pharmacist', 'warehouse_manager', 'atendente'])
  const canWriteoff = !!user?.role && allowedWriteoffRoles.has(user.role)

  const txt = mode === 'dark' ? '#fff' : '#0d2e1c'
  const txtSec = mode === 'dark' ? 'rgba(255,255,255,0.7)' : 'rgba(13,46,28,0.65)'
  const txtMut = mode === 'dark' ? 'rgba(255,255,255,0.45)' : 'rgba(13,46,28,0.45)'

  const glass: React.CSSProperties = {
    background: mode === 'dark' ? 'rgba(10,15,20,0.55)' : 'rgba(255,255,255,0.65)',
    backdropFilter: 'blur(30px)',
    WebkitBackdropFilter: 'blur(30px)',
    border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.5)'}`,
    borderRadius: 16,
  }

  // ---- Secao A: a vencer ----
  const [alertRows, setAlertRows] = useState<ExpiringAlertRow[]>([])
  const [resolutions, setResolutions] = useState<Set<string>>(new Set()) // expiry_tracking_id__color_band
  const [loadingAlerts, setLoadingAlerts] = useState(true)
  const [resolvingId, setResolvingId] = useState<string | null>(null)

  // ---- Secao B: vencidos ----
  const [rows, setRows] = useState<ExpiringToWriteoffRow[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loadingWriteoff, setLoadingWriteoff] = useState(true)
  const [cafLocationId, setCafLocationId] = useState<string>('')
  // Farmacia: a view traz o lote de cada estoque (CAF e satelites). Filtro por
  // estoque, abrindo na CAF (Andressa 28/10: mesmo lote em varios estoques
  // parecia duplicado e item so da satelite parecia "sem estoque" na CAF).
  const [locais, setLocais] = useState<{ id: string; code: string; name: string }[]>([])
  const [filtroLocal, setFiltroLocal] = useState<string>('CAF')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [aviso, setAviso] = useState('')
  // Duplo clique na baixa em massa + chave da rodada (a RPC tambem ignora lote
  // que ja foi zerado, entao repetir nao baixa duas vezes).
  const baixandoRef = useRef(false)
  const chaveRef = useRef<string>(crypto.randomUUID())

  const loadAll = async () => {
    setLoadingAlerts(true)
    setLoadingWriteoff(true)
    setError('')
    try {
      // Resolucao de alerta: farmacia grava em expiry_alert_resolutions
      // (chave real de expiry_tracking). Almoxarifado nao tem linha de lote
      // propria — a view empresta warehouse_items.id — entao usa tabela
      // propria (warehouse_expiry_resolutions), sem tocar na da farmacia.
      const resQuery = isWarehouse
        ? supabase.from('warehouse_expiry_resolutions').select('warehouse_item_id, color_band')
        : supabase.from('expiry_alert_resolutions').select('expiry_tracking_id, color_band')

      const [alertData, writeoffData, locs, resData] = await Promise.all([
        // Só itens do módulo atual — a view junta farmácia + almoxarifado.
        supabase.from('v_itens_a_vencer').select('*').eq('item_type', itemType).order('expiry_date'),
        stockService.listExpiringToWriteoff(),
        stockService.getLocations(),
        resQuery,
      ])

      if (alertData.error) throw alertData.error

      setAlertRows((alertData.data || []) as ExpiringAlertRow[])
      setRows(writeoffData)

      const caf = locs.find((l) => l.code === 'CAF')
      if (caf) setCafLocationId(caf.id)
      setLocais(locs.map((l) => ({ id: l.id, code: String(l.code), name: l.name })))

      // Construir set de resolvidos: "id__color_band"
      const resolvedSet = new Set<string>()
      ;(resData.data || []).forEach((r: any) => {
        const id = isWarehouse ? r.warehouse_item_id : r.expiry_tracking_id
        resolvedSet.add(`${id}__${r.color_band}`)
      })
      setResolutions(resolvedSet)
    } catch (e: any) {
      setError(getErrorMessage(e))
    } finally {
      setLoadingAlerts(false)
      setLoadingWriteoff(false)
    }
  }

  // Recarrega ao trocar de módulo (itemType muda pharmacy/warehouse)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadAll() }, [itemType])

  // Almoxarifado segue o POP.ALMX-E-PRO.12 (Rafaela 18/11): ate 30 dias
  // etiqueta LARANJA, de 31 a 90 dias etiqueta AMARELA, acima de 90 sem
  // etiqueta. Conta os dias exatos; a faixa da view (1/3/6 meses) fica so
  // como chave do "Marcar como Resolvido" (laranja=1m, amarela=3m, sem=6m).
  const hojeMs = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() })()
  const diasPara = (iso: string) => {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
    return Math.round((new Date(y, m - 1, d).getTime() - hojeMs) / 86400000)
  }
  const popConfig = {
    '1m': {
      bg: mode === 'dark' ? 'rgba(249,115,22,0.14)' : 'rgba(255,237,213,0.9)',
      border: mode === 'dark' ? 'rgba(249,115,22,0.4)' : 'rgba(249,115,22,0.45)',
      badge: '#ea580c',
      label: 'Etiqueta LARANJA',
    },
    '3m': {
      bg: mode === 'dark' ? 'rgba(234,179,8,0.14)' : 'rgba(254,249,195,0.9)',
      border: mode === 'dark' ? 'rgba(234,179,8,0.4)' : 'rgba(202,138,4,0.4)',
      badge: '#ca8a04',
      label: 'Etiqueta AMARELA',
    },
    '6m': {
      bg: mode === 'dark' ? 'rgba(148,163,184,0.10)' : 'rgba(241,245,249,0.9)',
      border: mode === 'dark' ? 'rgba(148,163,184,0.3)' : 'rgba(100,116,139,0.25)',
      badge: '#64748b',
      label: 'Sem etiqueta (mais de 90 dias)',
    },
  } as Record<ExpiryColorBand, { bg: string; border: string; badge: string; label: string }>
  const faixaPop = (iso: string): ExpiryColorBand => {
    const dias = diasPara(iso)
    return dias <= 30 ? '1m' : dias <= 90 ? '3m' : '6m'
  }
  const faixaDe = (r: ExpiringAlertRow): ExpiryColorBand => (isWarehouse ? faixaPop(r.expiry_date) : r.color_band)

  // Filtrar resolvidos client-side
  const localPorId = new Map(locais.map((l) => [l.id, l]))
  const codigoLocal = (id: string | null | undefined) => (id ? localPorId.get(id)?.code : undefined)
  const nomeLocal = (code: string | null | undefined) => locais.find((l) => l.code === code)?.name ?? code ?? '—'
  const filtrarLocal = !isWarehouse && filtroLocal !== 'ALL'
  // Estoques da farmacia que tem lote na lista (CAF primeiro)
  const locaisNaLista = Array.from(new Set(alertRows.map((r) => codigoLocal(r.location_id)).filter(Boolean) as string[]))
    .concat(filtroLocal !== 'ALL' ? [filtroLocal] : [])
    .filter((c, i, a) => a.indexOf(c) === i)
    .sort((a, b) => (a === 'CAF' ? -1 : b === 'CAF' ? 1 : a.localeCompare(b)))

  const visibleAlerts = alertRows.filter(
    (r) => !resolutions.has(`${r.expiry_tracking_id}__${faixaDe(r)}`)
      && (!filtrarLocal || codigoLocal(r.location_id) === filtroLocal)
  )

  // Seção B (vencidos a baixar): a view expiring_to_writeoff também mistura
  // os módulos — filtra pelo módulo atual.
  const visibleWriteoff = rows.filter((r) => r.item_type === itemType
    && (!filtrarLocal || r.location_code === filtroLocal))

  const handleResolve = async (row: ExpiringAlertRow) => {
    if (!user?.id) return
    setResolvingId(row.expiry_tracking_id)
    try {
      // row.expiry_tracking_id aqui e o warehouse_items.id (view empresta
      // esse id pro almoxarifado) — grava na tabela propria dele.
      const { error: e } = isWarehouse
        ? await supabase.from('warehouse_expiry_resolutions').insert({
            warehouse_item_id: row.expiry_tracking_id,
            color_band: faixaDe(row),
            resolved_by: user.id,
          })
        : await supabase.from('expiry_alert_resolutions').insert({
            expiry_tracking_id: row.expiry_tracking_id,
            color_band: row.color_band,
            resolved_by: user.id,
          })
      if (e) throw e
      setResolutions((prev) => new Set([...prev, `${row.expiry_tracking_id}__${faixaDe(row)}`]))
    } catch (e: any) {
      setError(getErrorMessage(e))
    } finally {
      setResolvingId(null)
    }
  }

  // ---- Color band helpers ----
  const bandConfig: Record<ExpiryColorBand, { bg: string; border: string; badge: string; label: string }> = {
    '1m': {
      bg: mode === 'dark' ? 'rgba(239,68,68,0.12)' : 'rgba(254,226,226,0.8)',
      border: mode === 'dark' ? 'rgba(239,68,68,0.3)' : 'rgba(239,68,68,0.25)',
      badge: '#ef4444',
      label: 'Vence em < 1 mes',
    },
    '3m': {
      bg: mode === 'dark' ? 'rgba(249,115,22,0.12)' : 'rgba(255,237,213,0.8)',
      border: mode === 'dark' ? 'rgba(249,115,22,0.3)' : 'rgba(249,115,22,0.25)',
      badge: '#f97316',
      label: 'Vence em < 3 meses',
    },
    '6m': {
      bg: mode === 'dark' ? 'rgba(234,179,8,0.12)' : 'rgba(254,249,195,0.8)',
      border: mode === 'dark' ? 'rgba(234,179,8,0.3)' : 'rgba(234,179,8,0.25)',
      badge: '#eab308',
      label: 'Vence em < 6 meses',
    },
  }

  const bandEmoji: Record<ExpiryColorBand, string> = { '1m': '🔴', '3m': '🟠', '6m': '🟡' }


  // ---- Writeoff helpers ----
  const toggle = (id: string) =>
    setSelected((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id); else n.add(id)
      return n
    })
  const toggleAll = () =>
    setSelected((prev) =>
      prev.size === visibleWriteoff.length ? new Set() : new Set(visibleWriteoff.map((r) => r.expiry_tracking_id))
    )

  const totalLoss = visibleWriteoff
    .filter((r) => selected.has(r.expiry_tracking_id))
    .reduce((sum, r) => sum + (Number(r.estimated_loss) || 0), 0)

  // Baixa numa unica transacao no banco: cada lote sai do SEU estoque
  // (CAF/satelite) e o proprio lote zera. Antes era um laco no navegador que
  // tirava tudo da CAF, nao abatia o lote e parava no meio em caso de erro.
  const handleWriteoff = async () => {
    if (selected.size === 0 || !user?.id || baixandoRef.current) return
    baixandoRef.current = true
    setSubmitting(true)
    setError('')
    setAviso('')
    try {
      const ids = visibleWriteoff.filter((row) => selected.has(row.expiry_tracking_id)).map((r) => r.expiry_tracking_id)
      const { data, error: e } = await supabase.rpc('baixar_vencidos', { p_lotes: ids, p_chave: chaveRef.current })
      if (e) throw e
      const r = data as { lotes: number; quantidade_total: number; ja_baixados: number }
      setAviso(`Baixa registrada: ${r.lotes} lote(s), ${r.quantidade_total} unidade(s).${r.ja_baixados ? ` ${r.ja_baixados} lote(s) já estavam baixados.` : ''}`)
      chaveRef.current = crypto.randomUUID()
      setSelected(new Set())
      await loadAll()
    } catch (e: any) {
      setError(getErrorMessage(e))
    } finally {
      baixandoRef.current = false
      setSubmitting(false)
    }
  }

  if (!canWriteoff) {
    return (
      <div className="max-w-3xl mx-auto p-6">
        <div className="p-6" style={glass}>
          <h1 className="text-xl font-semibold" style={{ color: txt }}>Sem permissao</h1>
          <p className="text-sm mt-2" style={{ color: txtSec }}>
            Apenas coordenacao/farmaceutico podem acessar esta pagina.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-5xl mx-auto space-y-8">
      {/* Header */}
      <div className="flex items-center gap-4">
        <button
          onClick={() => navigate(-1)}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            width: 40, height: 40, borderRadius: 10, cursor: 'pointer',
            background: mode === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)',
            border: `1px solid ${mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'}`,
            color: txt,
          }}
        >
          <ArrowLeft size={18} />
        </button>
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2" style={{ color: txt }}>
            <AlertTriangle size={22} /> Itens a Vencer — {moduloLabel}
          </h1>
          <p className="text-sm" style={{ color: txtSec }}>
            Itens proximos do vencimento e itens vencidos para baixa em massa.
          </p>
        </div>
      </div>

      {aviso && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm">{aviso}</div>
      )}
      {error && (
        <div className="p-4 rounded-xl bg-red-100 border border-red-200 flex items-center gap-2 text-red-800 text-sm">
          <AlertCircle size={16} /> {error}
        </div>
      )}

      {!isWarehouse && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium" style={{ color: txtSec }}>Estoque:</span>
          {[...locaisNaLista, 'ALL'].map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => { setFiltroLocal(c); setSelected(new Set()) }}
              className="text-xs font-semibold px-3 py-1.5 rounded-full border"
              style={filtroLocal === c
                ? { background: '#10b981', borderColor: '#10b981', color: '#fff' }
                : { borderColor: mode === 'dark' ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)', color: txt }}
            >
              {c === 'ALL' ? 'Todos os estoques' : nomeLocal(c)}
            </button>
          ))}
        </div>
      )}

      {/* ===== SECAO A: PROXIMOS DE VENCER ===== */}
      <section className="space-y-3">
        <h2 className="text-lg font-bold flex items-center gap-2" style={{ color: txt }}>
          <AlertTriangle size={18} style={{ color: '#f59e0b' }} />
          Proximos de Vencer
        </h2>

        {loadingAlerts ? (
          <div className="p-12 flex justify-center" style={glass}>
            <Loader2 className="w-6 h-6 animate-spin" style={{ color: txtMut }} />
          </div>
        ) : visibleAlerts.length === 0 ? (
          <div className="p-8 text-center" style={glass}>
            <CheckCircle2 size={32} className="mx-auto mb-3" style={{ color: '#10b981' }} />
            <p className="text-sm font-medium" style={{ color: txtSec }}>
              Nenhum item proximo do vencimento!
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {visibleAlerts.map((r) => {
              const faixa = faixaDe(r)
              const cfg = (isWarehouse ? popConfig[faixa] : bandConfig[faixa]) || bandConfig['6m']
              const dias = diasPara(r.expiry_date)
              return (
                <div
                  key={`${r.expiry_tracking_id}-${faixa}`}
                  className="p-4 rounded-xl flex items-center gap-4"
                  style={{ background: cfg.bg, border: `1px solid ${cfg.border}` }}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <p className="font-semibold text-sm" style={{ color: txt }}>{r.item_name}</p>
                      <span
                        className="text-xs font-semibold px-2 py-0.5 rounded-full"
                        style={{
                          background: `${cfg.badge}22`,
                          color: cfg.badge,
                          border: `1px solid ${cfg.badge}44`,
                        }}
                      >
                        {isWarehouse ? cfg.label : `${bandEmoji[faixa]} ${cfg.label}`}
                      </span>
                      {isWarehouse && (
                        <span className="text-xs font-medium" style={{ color: cfg.badge }}>
                          {dias <= 0 ? 'vence hoje' : dias === 1 ? 'falta 1 dia' : `faltam ${dias} dias`}
                        </span>
                      )}
                    </div>
                    <p className="text-xs" style={{ color: txtSec }}>
                      Lote <strong>{r.batch_number}</strong>
                      {' · '}
                      Validade:{' '}
                      <strong style={{ color: cfg.badge }}>
                        {dataBR(r.expiry_date)}
                      </strong>
                      {' · '}
                      Saldo: <strong>{r.current_quantity}</strong>
                      {!isWarehouse && (
                        <>
                          {' · '}
                          Estoque: <strong>{nomeLocal(codigoLocal(r.location_id))}</strong>
                        </>
                      )}
                      {r.estimated_value != null && (
                        <>
                          {' · '}
                          Valor estimado:{' '}
                          <strong>
                            {Number(r.estimated_value).toLocaleString('pt-BR', {
                              style: 'currency',
                              currency: 'BRL',
                            })}
                          </strong>
                        </>
                      )}
                    </p>
                  </div>
                  {canResolve && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={resolvingId === r.expiry_tracking_id}
                      onClick={() => handleResolve(r)}
                      style={{ borderColor: cfg.badge, color: cfg.badge, flexShrink: 0 }}
                    >
                      {resolvingId === r.expiry_tracking_id ? (
                        <Loader2 size={12} className="animate-spin mr-1" />
                      ) : (
                        <Check size={12} className="mr-1" />
                      )}
                      Marcar como Resolvido
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* ===== SECAO B: VENCIDOS A BAIXAR ===== */}
      <section className="space-y-3">
        <h2 className="text-lg font-bold flex items-center gap-2" style={{ color: txt }}>
          <CalendarX size={18} style={{ color: '#ef4444' }} />
          Vencidos — Dar Baixa
        </h2>
        <p className="text-sm" style={{ color: txtSec }}>
          Itens com validade expirada e saldo positivo. Selecione para dar baixa em massa.
        </p>

        <div className="p-6" style={glass}>
          {loadingWriteoff ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin" style={{ color: txtMut }} />
            </div>
          ) : visibleWriteoff.length === 0 ? (
            <p className="text-sm text-center py-8" style={{ color: txtMut }}>
              Nenhum item vencido com saldo. Tudo limpo! 🎉
            </p>
          ) : (
            <>
              <div
                className="flex items-center justify-between mb-4 pb-3 border-b"
                style={{
                  borderColor: mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
                }}
              >
                <label className="flex items-center gap-2 text-sm cursor-pointer" style={{ color: txt }}>
                  <input
                    type="checkbox"
                    checked={selected.size === visibleWriteoff.length && visibleWriteoff.length > 0}
                    onChange={toggleAll}
                  />
                  {selected.size === visibleWriteoff.length ? 'Desmarcar todos' : `Selecionar todos (${visibleWriteoff.length})`}
                </label>
                <div className="text-right">
                  {selected.size > 0 && (
                    <p className="text-xs" style={{ color: txtMut }}>
                      {selected.size} selecionados · perda estimada:{' '}
                      <strong style={{ color: '#ef4444' }}>
                        {totalLoss.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}
                      </strong>
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                {visibleWriteoff.map((r) => (
                  <label
                    key={r.expiry_tracking_id}
                    className="flex items-center gap-3 p-3 rounded-lg cursor-pointer transition-colors"
                    style={{
                      background: selected.has(r.expiry_tracking_id)
                        ? mode === 'dark'
                          ? 'rgba(239,68,68,0.1)'
                          : 'rgba(239,68,68,0.05)'
                        : mode === 'dark'
                          ? 'rgba(255,255,255,0.03)'
                          : 'rgba(0,0,0,0.02)',
                      border: `1px solid ${
                        selected.has(r.expiry_tracking_id)
                          ? '#ef4444'
                          : mode === 'dark'
                            ? 'rgba(255,255,255,0.08)'
                            : 'rgba(0,0,0,0.06)'
                      }`,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selected.has(r.expiry_tracking_id)}
                      onChange={() => toggle(r.expiry_tracking_id)}
                      className="flex-shrink-0"
                    />
                    <div className="flex-1">
                      <p className="font-medium text-sm" style={{ color: txt }}>{r.item_name}</p>
                      <p className="text-xs mt-0.5" style={{ color: txtMut }}>
                        Lote <strong>{r.batch_number}</strong> · Venc:{' '}
                        <strong style={{ color: '#ef4444' }}>
                          {dataBR(r.expiry_date)}
                        </strong>
                        {' · '}Saldo: <strong>{r.current_quantity}</strong>
                        {' · '}Estoque: <strong>{nomeLocal(r.location_code)}</strong>
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-sm font-semibold" style={{ color: '#ef4444' }}>
                        {r.estimated_loss !== null
                          ? Number(r.estimated_loss).toLocaleString('pt-BR', {
                              style: 'currency',
                              currency: 'BRL',
                            })
                          : '—'}
                      </p>
                    </div>
                  </label>
                ))}
              </div>

              <div className="flex justify-end pt-4">
                <Button
                  onClick={handleWriteoff}
                  disabled={selected.size === 0 || submitting}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  {submitting ? (
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  ) : (
                    <Check className="w-4 h-4 mr-2" />
                  )}
                  Dar baixa em {selected.size} item(s)
                </Button>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  )
}
