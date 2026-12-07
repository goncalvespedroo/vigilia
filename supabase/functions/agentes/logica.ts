// Vigília · Edge Function "agentes" — regras puras (sem banco, sem rede).
// Ficam separadas do servidor para poderem ser testadas com `node --test`.

export const DURACAO_PADRAO_MIN = 60
export const JANELA_MAX_DIAS = 62

export const TIPOS_TAREFA = ['tarefa', 'prova', 'entrega', 'trabalho_grupo', 'reuniao'] as const
export const PRIORIDADES = ['baixa', 'normal', 'alta', 'maxima'] as const
/** Tipos de tarefa com hora marcada que ocupam a agenda (entram na checagem de conflito). */
export const TIPOS_QUE_OCUPAM_AGENDA = ['prova', 'reuniao'] as const

export type TipoTarefa = (typeof TIPOS_TAREFA)[number]
export type Prioridade = (typeof PRIORIDADES)[number]
export type Resultado<T> = { ok: true; valor: T } | { ok: false; erro: string }

const ok = <T>(valor: T): Resultado<T> => ({ ok: true, valor })
const falha = <T>(erro: string): Resultado<T> => ({ ok: false, erro })

// ---------------------------------------------------------------------------
// Datas e fuso
// ---------------------------------------------------------------------------
function partes(d: Date, fuso: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).map((x) => [x.type, x.value]),
  )
  return { ano: +p.year!, mes: +p.month!, dia: +p.day!, hora: +p.hour!, min: +p.minute!, seg: +p.second! }
}

/** Instante UTC de "data + hora local" no fuso (mesma técnica da função lembretes). */
export function instanteLocal(ano: number, mes: number, dia: number, hora: number, min: number, seg: number, fuso: string): Date {
  const alvo = Date.UTC(ano, mes - 1, dia, hora, min, seg)
  let t = alvo
  for (let i = 0; i < 2; i++) {
    const p = partes(new Date(t), fuso)
    t += alvo - Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.min, p.seg)
  }
  return new Date(t)
}

const RE_DATA = /^(\d{4})-(\d{2})-(\d{2})$/
const RE_LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
const RE_COM_FUSO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

function dataValida(a: number, m: number, d: number) {
  const x = new Date(Date.UTC(a, m - 1, d))
  return x.getUTCFullYear() === a && x.getUTCMonth() === m - 1 && x.getUTCDate() === d
}

export type Quando =
  | { tipo: 'dia'; instante: Date } // só a data: "dia inteiro" (23:59:59 local, como no app)
  | { tipo: 'hora'; instante: Date }

const FORMATOS = 'Use AAAA-MM-DD, AAAA-MM-DDTHH:MM (hora local) ou ISO 8601 com fuso.'

/**
 * Lê data/hora vinda de um agente.
 *  - "2026-12-10"                → dia inteiro (se `aceitaDia`)
 *  - "2026-12-10T14:30"          → hora local no fuso configurado
 *  - "2026-12-10T14:30:00-03:00" → instante exato
 */
export function lerQuando(v: unknown, campo: string, fuso: string, aceitaDia: boolean): Resultado<Quando> {
  if (typeof v !== 'string' || !v.trim()) return falha(`"${campo}" precisa ser texto. ${FORMATOS}`)
  const s = v.trim()

  const d = RE_DATA.exec(s)
  if (d) {
    if (!aceitaDia) return falha(`"${campo}" precisa ter horário (AAAA-MM-DDTHH:MM).`)
    const [a, m, dia] = [+d[1]!, +d[2]!, +d[3]!]
    if (!dataValida(a, m, dia)) return falha(`"${campo}" tem uma data que não existe: ${s}.`)
    return ok({ tipo: 'dia', instante: instanteLocal(a, m, dia, 23, 59, 59, fuso) })
  }

  const l = RE_LOCAL.exec(s)
  if (l) {
    const [a, m, dia, h, mi, sg] = [+l[1]!, +l[2]!, +l[3]!, +l[4]!, +l[5]!, +(l[6] ?? 0)]
    if (!dataValida(a, m, dia) || h > 23 || mi > 59 || sg > 59) return falha(`"${campo}" tem data ou hora inválida: ${s}.`)
    return ok({ tipo: 'hora', instante: instanteLocal(a, m, dia, h, mi, sg, fuso) })
  }

  if (RE_COM_FUSO.test(s)) {
    const x = new Date(s)
    if (Number.isNaN(x.getTime())) return falha(`"${campo}" tem data ou hora inválida: ${s}.`)
    return ok({ tipo: 'hora', instante: x })
  }

  return falha(`"${campo}" em formato desconhecido: ${s}. ${FORMATOS}`)
}

// ---------------------------------------------------------------------------
// Conflito de horários
// ---------------------------------------------------------------------------
export interface Intervalo {
  inicio: Date
  fim: Date
}

export interface Bloco extends Intervalo {
  id: string
  origem: 'reuniao' | 'tarefa'
  titulo: string
  local?: string | null
}

/** Sem fim informado, o compromisso dura DURACAO_PADRAO_MIN. */
export function intervalo(inicio: Date, fim?: Date | null): Intervalo {
  return { inicio, fim: fim ?? new Date(inicio.getTime() + DURACAO_PADRAO_MIN * 60_000) }
}

/** Intervalos semiabertos [inicio, fim): terminar às 10h e começar às 10h não é conflito. */
export function sobrepoe(a: Intervalo, b: Intervalo) {
  return a.inicio < b.fim && b.inicio < a.fim
}

export function conflitos(novo: Intervalo, existentes: Bloco[]): Bloco[] {
  return existentes
    .filter((b) => sobrepoe(novo, b))
    .sort((x, y) => x.inicio.getTime() - y.inicio.getTime())
}

// ---------------------------------------------------------------------------
// Validação das ações
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>
const ehObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function texto(o: Obj, campo: string, max: number, obrigatorio: boolean): Resultado<string | null> {
  const v = o[campo]
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    return obrigatorio ? falha(`"${campo}" é obrigatório.`) : ok(null)
  }
  if (typeof v !== 'string') return falha(`"${campo}" precisa ser texto.`)
  const s = v.trim()
  if (s.length > max) return falha(`"${campo}" passa de ${max} caracteres.`)
  return ok(s)
}

function booleano(o: Obj, campo: string, padrao: boolean): Resultado<boolean> {
  const v = o[campo]
  if (v === undefined || v === null) return ok(padrao)
  if (typeof v !== 'boolean') return falha(`"${campo}" precisa ser true ou false.`)
  return ok(v)
}

function opcao<T extends string>(o: Obj, campo: string, opcoes: readonly T[], padrao: T): Resultado<T> {
  const v = o[campo]
  if (v === undefined || v === null || v === '') return ok(padrao)
  if (typeof v !== 'string' || !(opcoes as readonly string[]).includes(v)) {
    return falha(`"${campo}" precisa ser um destes: ${opcoes.join(', ')}.`)
  }
  return ok(v as T)
}

export interface TarefaEntrada {
  titulo: string
  descricao: string | null
  tipo: TipoTarefa
  prioridade: Prioridade
  prazo: Date | null
  prazo_dia_inteiro: boolean
  area: string | null
  agente: string | null
  avisar: boolean
  forcar: boolean
}

export function validarTarefa(entrada: unknown, fuso: string): Resultado<TarefaEntrada> {
  if (!ehObj(entrada)) return falha('Envie um objeto JSON.')
  const titulo = texto(entrada, 'titulo', 300, true)
  if (!titulo.ok) return titulo
  const descricao = texto(entrada, 'descricao', 5000, false)
  if (!descricao.ok) return descricao
  const tipo = opcao(entrada, 'tipo', TIPOS_TAREFA, 'tarefa')
  if (!tipo.ok) return tipo
  const prioridade = opcao(entrada, 'prioridade', PRIORIDADES, 'normal')
  if (!prioridade.ok) return prioridade
  const area = texto(entrada, 'area', 60, false)
  if (!area.ok) return area
  const agente = texto(entrada, 'agente', 60, false)
  if (!agente.ok) return agente
  const avisar = booleano(entrada, 'avisar', false)
  if (!avisar.ok) return avisar
  const forcar = booleano(entrada, 'forcar', false)
  if (!forcar.ok) return forcar

  let prazo: Quando | null = null
  if (entrada.prazo !== undefined && entrada.prazo !== null && entrada.prazo !== '') {
    const q = lerQuando(entrada.prazo, 'prazo', fuso, true)
    if (!q.ok) return q
    prazo = q.valor
  }

  return ok({
    titulo: titulo.valor!,
    descricao: descricao.valor,
    tipo: tipo.valor,
    prioridade: prioridade.valor,
    prazo: prazo?.instante ?? null,
    prazo_dia_inteiro: prazo?.tipo === 'dia',
    area: area.valor,
    agente: agente.valor,
    avisar: avisar.valor,
    forcar: forcar.valor,
  })
}

/** Tarefa com hora marcada de um tipo que ocupa a agenda → precisa checar conflito. */
export function tarefaOcupaAgenda(t: Pick<TarefaEntrada, 'tipo' | 'prazo' | 'prazo_dia_inteiro'>) {
  return t.prazo !== null && !t.prazo_dia_inteiro && (TIPOS_QUE_OCUPAM_AGENDA as readonly string[]).includes(t.tipo)
}

export interface CompromissoEntrada {
  titulo: string
  inicio: Date
  fim: Date | null
  local: string | null
  area: string | null
  agente: string | null
  avisar: boolean
  forcar: boolean
}

export function validarCompromisso(entrada: unknown, fuso: string): Resultado<CompromissoEntrada> {
  if (!ehObj(entrada)) return falha('Envie um objeto JSON.')
  const titulo = texto(entrada, 'titulo', 200, true)
  if (!titulo.ok) return titulo
  const local = texto(entrada, 'local', 300, false)
  if (!local.ok) return local
  const area = texto(entrada, 'area', 60, false)
  if (!area.ok) return area
  const agente = texto(entrada, 'agente', 60, false)
  if (!agente.ok) return agente
  const avisar = booleano(entrada, 'avisar', false)
  if (!avisar.ok) return avisar
  const forcar = booleano(entrada, 'forcar', false)
  if (!forcar.ok) return forcar

  const inicio = lerQuando(entrada.inicio, 'inicio', fuso, false)
  if (!inicio.ok) return inicio
  let fim: Date | null = null
  if (entrada.fim !== undefined && entrada.fim !== null && entrada.fim !== '') {
    const f = lerQuando(entrada.fim, 'fim', fuso, false)
    if (!f.ok) return f
    if (f.valor.instante <= inicio.valor.instante) return falha('"fim" precisa ser depois de "inicio".')
    fim = f.valor.instante
  }

  return ok({
    titulo: titulo.valor!,
    inicio: inicio.valor.instante,
    fim,
    local: local.valor,
    area: area.valor,
    agente: agente.valor,
    avisar: avisar.valor,
    forcar: forcar.valor,
  })
}

export function validarPeriodo(entrada: unknown, fuso: string): Resultado<Intervalo> {
  if (!ehObj(entrada)) return falha('Envie um objeto JSON.')
  const de = lerQuando(entrada.de, 'de', fuso, true)
  if (!de.ok) return de
  const ate = lerQuando(entrada.ate, 'ate', fuso, true)
  if (!ate.ok) return ate
  // "de" só com data começa à meia-noite; "ate" só com data vai até o fim do dia.
  const inicio = de.valor.tipo === 'dia' ? new Date(de.valor.instante.getTime() - (23 * 3600 + 59 * 60 + 59) * 1000) : de.valor.instante
  const fim = ate.valor.tipo === 'dia' ? new Date(ate.valor.instante.getTime() + 1000) : ate.valor.instante
  if (fim <= inicio) return falha('"ate" precisa ser depois de "de".')
  if (fim.getTime() - inicio.getTime() > JANELA_MAX_DIAS * 86_400_000) return falha(`Período máximo: ${JANELA_MAX_DIAS} dias.`)
  return ok({ inicio, fim })
}

/** Procura a área pelo nome, sem diferenciar maiúsculas nem acentos. */
export function acharArea<T extends { nome: string }>(areas: T[], nome: string): T | undefined {
  const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase()
  const alvo = norm(nome)
  return areas.find((a) => norm(a.nome) === alvo)
}

/** Comparação em tempo constante (não vaza, pelo tempo de resposta, quantos caracteres batem). */
export function segredoConfere(recebido: string, esperado: string) {
  if (!esperado) return false
  const a = new TextEncoder().encode(recebido)
  const b = new TextEncoder().encode(esperado)
  let dif = a.length ^ b.length
  for (let i = 0; i < b.length; i++) dif |= (a[i % (a.length || 1)] ?? 0) ^ b[i]!
  return dif === 0
}
