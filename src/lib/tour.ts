// Tour guiado (Driver.js) — mostra passo a passo onde clicar.
// Regras (aprendidas no Portal de Pagamentos):
//  - allowClose:false: clique fora/Esc NAO fecha. So "Entendi" (ultimo passo)
//    ou "Pular guia" saem — e so ai marca como visto. Um clique acidental nao
//    queima o guia.
//  - "Ja viu" fica no banco (users.tours_vistos), nao no navegador.
//  - Tudo fail-silent: o guia nunca pode travar a tela.
//  - Passo cujo elemento nao esta na tela e descartado antes de rodar.
import { driver, type Driver } from 'driver.js'
import 'driver.js/dist/driver.css'
import { supabase } from '@/lib/supabase'

export type NomeTour = 'pedido_tipo' | 'pedido_detalhes' | 'pedido_itens' | 'pedido_revisao'

export interface PassoTour {
  element?: string
  titulo: string
  texto: string
  lado?: 'top' | 'right' | 'bottom' | 'left'
}

let ativo: Driver | null = null

function visivel(p: PassoTour) {
  if (!p.element) return true
  const el = document.querySelector(p.element)
  return !!el && el.getClientRects().length > 0
}

export function iniciarTour(nome: NomeTour, passos: PassoTour[]) {
  try {
    if (ativo?.isActive()) ativo.destroy()
    const lista = passos.filter(visivel)
    if (lista.length === 0) return
    const d = driver({
      showProgress: true,
      progressText: '{{current}} de {{total}}',
      nextBtnText: 'Próximo',
      prevBtnText: 'Voltar',
      doneBtnText: 'Entendi',
      allowClose: false,
      stagePadding: 6,
      popoverClass: 'sgi-tour',
      steps: lista.map((p) => ({
        element: p.element,
        popover: { title: p.titulo, description: p.texto, side: p.lado, align: 'start' as const },
      })),
      onPopoverRender: (popover) => {
        if (lista.length < 2) return
        const pular = document.createElement('button')
        pular.innerText = 'Pular guia'
        pular.className = 'sgi-tour-pular'
        pular.onclick = () => d.destroy()
        popover.footerButtons.prepend(pular)
      },
      onDestroyed: () => {
        ativo = null
        window.dispatchEvent(new Event('sgi-tour-fim'))
        void supabase.rpc('marcar_tour_visto', { p_tour: nome }).then(() => {}, () => {})
      },
    })
    ativo = d
    d.drive()
  } catch (e) {
    console.warn('tour falhou', e)
  }
}

// Espera o primeiro elemento do tour aparecer (tela carregando) ate 6s.
async function esperar(seletor?: string) {
  if (!seletor) return
  for (let i = 0; i < 30; i++) {
    if (document.querySelector(seletor)) return
    await new Promise((r) => setTimeout(r, 200))
  }
}

type StatusTour = { enfermagem: boolean; vistos: Record<string, string> }
// Cache por usuario (troca de login na mesma aba nao herda o status do anterior).
const cache = new Map<string, Promise<StatusTour | null>>()

export async function statusTour(): Promise<StatusTour | null> {
  try {
    const { data: { session } } = await supabase.auth.getSession()
    const uid = session?.user?.id
    if (!uid) return null
    if (!cache.has(uid)) {
      cache.set(uid, Promise.resolve(supabase.rpc('tour_status'))
        .then(({ data, error }) => (error || !data ? null : (data as StatusTour)))
        .catch(() => null))
    }
    return await cache.get(uid)!
  } catch {
    return null
  }
}

// Abre sozinho na primeira vez, so para a enfermagem.
export async function tourNoPrimeiroAcesso(nome: NomeTour, passos: PassoTour[]) {
  try {
    const s = await statusTour()
    if (!s?.enfermagem || s.vistos?.[nome]) return
    s.vistos = { ...(s.vistos ?? {}), [nome]: new Date().toISOString() }
    await esperar(passos.find((p) => p.element)?.element)
    await new Promise((r) => setTimeout(r, 400))
    iniciarTour(nome, passos)
  } catch {
    /* guia nunca trava a tela */
  }
}
