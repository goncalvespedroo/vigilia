// Vigília · Edge Function "agentes"
//
// Porta de entrada para agentes externos (OpenBot etc.) registrarem coisas no Vigília
// sem a senha do usuário. Uso individual: tudo é gravado para VIGILIA_AGENTES_USER_ID.
//
// Autenticação: header `x-vigilia-agente: <VIGILIA_AGENTES_SECRET>`.
// Corpo (POST, JSON): { "acao": "...", ...campos }
//
//   criar_tarefa         → aviso/pendência no Kanban (tabela tarefas)
//   criar_compromisso    → compromisso na agenda (tabela reunioes), com checagem de conflito
//   listar_compromissos  → o que está marcado num período
//   listar_areas         → nomes de área aceitos
//
// Conflito: compromisso (ou tarefa prova/reunião com hora) que cruza outro agendado
// NÃO é salvo; a resposta (409) traz os conflitos. Reenvie com "forcar": true para salvar mesmo assim.
//
// Deploy: npx supabase functions deploy agentes --no-verify-jwt --use-api
// Secrets: VIGILIA_AGENTES_SECRET, VIGILIA_AGENTES_USER_ID (opcional: VIGILIA_AGENTES_FUSO)
//          VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (já usados pela função lembretes) para "avisar": true

import { createClient } from 'npm:@supabase/supabase-js@2'
import webpush from 'npm:web-push@3.6.7'
import {
  acharArea, conflitos, intervalo, segredoConfere, tarefaOcupaAgenda,
  validarCompromisso, validarPeriodo, validarTarefa,
  DURACAO_PADRAO_MIN, type Bloco, type Intervalo,
} from './logica.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const SEGREDO = Deno.env.get('VIGILIA_AGENTES_SECRET') ?? ''
const USER_ID = Deno.env.get('VIGILIA_AGENTES_USER_ID') ?? ''
const FUSO = Deno.env.get('VIGILIA_AGENTES_FUSO') || 'America/Fortaleza'

const VAPID_PUBLIC = Deno.env.get('VAPID_PUBLIC_KEY')
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY')
const pushDisponivel = Boolean(VAPID_PUBLIC && VAPID_PRIVATE)
if (pushDisponivel) webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') ?? SUPABASE_URL, VAPID_PUBLIC!, VAPID_PRIVATE!)

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })

const json = (dados: unknown, status = 200) =>
  new Response(JSON.stringify(dados), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
const erro = (mensagem: string, status = 400, extra: Record<string, unknown> = {}) => json({ ok: false, erro: mensagem, ...extra }, status)

// ---------------------------------------------------------------------------
// Apoio
// ---------------------------------------------------------------------------
const H = 3600_000

const formatoLocal = new Intl.DateTimeFormat('pt-BR', {
  timeZone: FUSO, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
})
/** "qui., 10/12/2026, 14:00" — legível para o agente repassar ao usuário. */
const legivel = (d: Date) => formatoLocal.format(d)

const blocoParaResposta = (b: Bloco) => ({
  id: b.id, origem: b.origem, titulo: b.titulo, local: b.local ?? null,
  inicio: b.inicio.toISOString(), fim: b.fim.toISOString(),
  quando: `${legivel(b.inicio)} – ${new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, hour: '2-digit', minute: '2-digit' }).format(b.fim)}`,
})

async function areasDoUsuario() {
  const { data, error } = await admin.from('areas').select('id,nome').eq('user_id', USER_ID).eq('arquivada', false).order('ordem')
  if (error) throw error
  return (data ?? []) as { id: string; nome: string }[]
}

/** Resolve o nome da área; devolve erro com a lista de nomes válidos se não achar. */
async function resolverArea(nome: string | null): Promise<{ id: string | null } | { erro: string }> {
  if (!nome) return { id: null }
  const areas = await areasDoUsuario()
  const a = acharArea(areas, nome)
  if (!a) return { erro: `Área "${nome}" não existe. Áreas: ${areas.map((x) => x.nome).join(', ')}.` }
  return { id: a.id }
}

/** Tudo que ocupa a agenda e cruza a janela: reuniões agendadas + provas/reuniões com hora (tarefas pendentes). */
async function blocosOcupados(janela: Intervalo): Promise<Bloco[]> {
  const padrao = DURACAO_PADRAO_MIN * 60_000
  // Compromissos começam no máximo 24h antes da janela para ainda poderem cruzá-la.
  const desde = new Date(janela.inicio.getTime() - 24 * H).toISOString()
  const ate = janela.fim.toISOString()

  const [r, t] = await Promise.all([
    admin.from('reunioes').select('id,titulo,inicio,fim,local')
      .eq('user_id', USER_ID).eq('status', 'agendada').gt('inicio', desde).lt('inicio', ate),
    admin.from('tarefas').select('id,titulo,prazo')
      .eq('user_id', USER_ID).neq('status', 'feito').in('tipo', ['prova', 'reuniao'])
      .eq('prazo_dia_inteiro', false).is('reuniao_id', null).gt('prazo', desde).lt('prazo', ate),
  ])
  if (r.error) throw r.error
  if (t.error) throw t.error

  const blocos: Bloco[] = [
    ...(r.data ?? []).map((x) => {
      const inicio = new Date(x.inicio as string)
      return {
        id: x.id as string, origem: 'reuniao' as const, titulo: x.titulo as string, local: x.local as string | null,
        inicio, fim: x.fim ? new Date(x.fim as string) : new Date(inicio.getTime() + padrao),
      }
    }),
    ...(t.data ?? []).map((x) => {
      const inicio = new Date(x.prazo as string)
      return { id: x.id as string, origem: 'tarefa' as const, titulo: x.titulo as string, inicio, fim: new Date(inicio.getTime() + padrao) }
    }),
  ]
  return conflitos(janela, blocos)
}

async function avisarPorPush(titulo: string, corpo: string, url: string, tag: string) {
  if (!pushDisponivel) return { enviados: 0, motivo: 'push não configurado' }
  const { data: subs, error } = await admin.from('push_subscriptions').select('id,endpoint,p256dh,auth').eq('user_id', USER_ID)
  if (error) throw error
  let enviados = 0
  const mortas: string[] = []
  await Promise.all((subs ?? []).map(async (s) => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint as string, keys: { p256dh: s.p256dh as string, auth: s.auth as string } },
        JSON.stringify({ titulo, corpo, url, tag }),
        { TTL: 6 * 3600, urgency: 'high' },
      )
      enviados++
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode
      if (status === 404 || status === 410) mortas.push(s.id as string)
      else console.error('push falhou', status, (e as Error).message)
    }
  }))
  if (mortas.length) await admin.from('push_subscriptions').delete().in('id', mortas)
  return { enviados }
}

const assinatura = (agente: string | null) => (agente ? `Registrado pelo agente ${agente}.` : 'Registrado por um agente.')

// ---------------------------------------------------------------------------
// Ações
// ---------------------------------------------------------------------------
async function criarTarefa(corpo: unknown) {
  const v = validarTarefa(corpo, FUSO)
  if (!v.ok) return erro(v.erro)
  const t = v.valor

  const area = await resolverArea(t.area)
  if ('erro' in area) return erro(area.erro)

  if (tarefaOcupaAgenda(t) && !t.forcar) {
    const choques = await blocosOcupados(intervalo(t.prazo!))
    if (choques.length) {
      return erro('Conflito de horário: nada foi salvo. Pergunte ao usuário e reenvie com "forcar": true se ele quiser manter.', 409, {
        conflitos: choques.map(blocoParaResposta),
      })
    }
  }

  const descricao = [t.descricao, assinatura(t.agente)].filter(Boolean).join('\n\n')
  const { data, error } = await admin.from('tarefas').insert({
    user_id: USER_ID, area_id: area.id, titulo: t.titulo, descricao, tipo: t.tipo, prioridade: t.prioridade,
    prazo: t.prazo?.toISOString() ?? null, prazo_dia_inteiro: t.prazo_dia_inteiro,
  }).select('id,numero').single()
  if (error) throw error

  const aviso = t.avisar ? await avisarPorPush(t.agente ? `Aviso · ${t.agente}` : 'Aviso de agente', t.titulo, '/hoje', `agente-${data.id}`) : null
  return json({
    ok: true, id: data.id, codigo: `#${String(data.numero).padStart(4, '0')}`,
    prazo: t.prazo ? (t.prazo_dia_inteiro ? `até o fim de ${legivel(t.prazo).split(',').slice(0, 2).join(',')}` : legivel(t.prazo)) : null,
    aviso,
  }, 201)
}

async function criarCompromisso(corpo: unknown) {
  const v = validarCompromisso(corpo, FUSO)
  if (!v.ok) return erro(v.erro)
  const c = v.valor

  const area = await resolverArea(c.area)
  if ('erro' in area) return erro(area.erro)

  const janela = intervalo(c.inicio, c.fim)
  const choques = await blocosOcupados(janela)
  if (choques.length && !c.forcar) {
    return erro('Conflito de horário: nada foi salvo. Pergunte ao usuário e reenvie com "forcar": true se ele quiser manter.', 409, {
      conflitos: choques.map(blocoParaResposta),
    })
  }

  const { data, error } = await admin.from('reunioes').insert({
    user_id: USER_ID, area_id: area.id, titulo: c.titulo, inicio: c.inicio.toISOString(),
    fim: c.fim?.toISOString() ?? null, local: c.local, ata: assinatura(c.agente),
  }).select('id').single()
  if (error) throw error

  const aviso = c.avisar ? await avisarPorPush('Novo compromisso', `${c.titulo}\n${legivel(c.inicio)}`, `/reunioes/${data.id}`, `agente-${data.id}`) : null
  return json({
    ok: true, id: data.id, quando: blocoParaResposta({ id: data.id, origem: 'reuniao', titulo: c.titulo, local: c.local, ...janela }).quando,
    duracao_presumida: c.fim ? null : `${DURACAO_PADRAO_MIN} min (sem horário de término informado)`,
    salvo_apesar_de_conflitos: choques.map(blocoParaResposta),
    aviso,
  }, 201)
}

async function listarCompromissos(corpo: unknown) {
  const v = validarPeriodo(corpo, FUSO)
  if (!v.ok) return erro(v.erro)
  const blocos = await blocosOcupados(v.valor)
  return json({ ok: true, fuso: FUSO, compromissos: blocos.map(blocoParaResposta) })
}

// ---------------------------------------------------------------------------
// Servidor
// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method !== 'POST') return erro('Use POST.', 405)
  if (!SEGREDO || !USER_ID) return erro('Função sem configuração (VIGILIA_AGENTES_SECRET / VIGILIA_AGENTES_USER_ID).', 500)
  if (!segredoConfere(req.headers.get('x-vigilia-agente') ?? '', SEGREDO)) return erro('Segredo inválido.', 401)

  let corpo: Record<string, unknown>
  try {
    corpo = await req.json()
  } catch {
    return erro('Corpo precisa ser JSON.')
  }

  try {
    switch (corpo?.acao) {
      case 'criar_tarefa': return await criarTarefa(corpo)
      case 'criar_compromisso': return await criarCompromisso(corpo)
      case 'listar_compromissos': return await listarCompromissos(corpo)
      case 'listar_areas': return json({ ok: true, areas: (await areasDoUsuario()).map((a) => a.nome) })
      default: return erro('"acao" precisa ser: criar_tarefa, criar_compromisso, listar_compromissos ou listar_areas.')
    }
  } catch (e) {
    console.error(e)
    return erro('Erro interno ao gravar no Vigília.', 500)
  }
})
