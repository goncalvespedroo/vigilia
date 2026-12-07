// Testes das regras puras da função "agentes".
// Rodar: node --test supabase/functions/agentes/logica.test.ts   (Node 22.18+)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  acharArea, conflitos, intervalo, lerQuando, segredoConfere, sobrepoe, tarefaOcupaAgenda,
  validarCompromisso, validarPeriodo, validarTarefa, type Bloco,
} from './logica.ts'

const FUSO = 'America/Fortaleza' // UTC-3, sem horário de verão
const iso = (d: Date) => d.toISOString()

test('lerQuando: hora local é convertida pelo fuso', () => {
  const r = lerQuando('2026-12-10T14:30', 'inicio', FUSO, false)
  assert.ok(r.ok)
  assert.equal(r.valor.tipo, 'hora')
  assert.equal(iso(r.valor.instante), '2026-12-10T17:30:00.000Z')
})

test('lerQuando: ISO com fuso é respeitado como está', () => {
  const r = lerQuando('2026-12-10T14:30:00+00:00', 'inicio', FUSO, false)
  assert.ok(r.ok)
  assert.equal(iso(r.valor.instante), '2026-12-10T14:30:00.000Z')
})

test('lerQuando: só a data vira dia inteiro às 23:59:59 locais', () => {
  const r = lerQuando('2026-12-10', 'prazo', FUSO, true)
  assert.ok(r.ok)
  assert.equal(r.valor.tipo, 'dia')
  assert.equal(iso(r.valor.instante), '2026-12-11T02:59:59.000Z')
})

test('lerQuando: recusa só data quando a hora é obrigatória', () => {
  const r = lerQuando('2026-12-10', 'inicio', FUSO, false)
  assert.equal(r.ok, false)
})

test('lerQuando: recusa datas que não existem e formatos soltos', () => {
  assert.equal(lerQuando('2026-02-30', 'prazo', FUSO, true).ok, false)
  assert.equal(lerQuando('2026-12-10T25:00', 'inicio', FUSO, false).ok, false)
  assert.equal(lerQuando('quinta às 10h', 'inicio', FUSO, false).ok, false)
  assert.equal(lerQuando(1765000000, 'inicio', FUSO, false).ok, false)
})

test('lerQuando: respeita horário de verão em outro fuso', () => {
  // Nova York: 10 de julho é EDT (UTC-4)
  const r = lerQuando('2026-07-10T09:00', 'inicio', 'America/New_York', false)
  assert.ok(r.ok)
  assert.equal(iso(r.valor.instante), '2026-07-10T13:00:00.000Z')
})

const bloco = (id: string, ini: string, fim: string): Bloco => ({
  id, origem: 'reuniao', titulo: id, inicio: new Date(ini), fim: new Date(fim),
})

test('sobrepoe: encostar não é conflito; cruzar é', () => {
  const a = { inicio: new Date('2026-12-10T13:00Z'), fim: new Date('2026-12-10T14:00Z') }
  assert.equal(sobrepoe(a, { inicio: new Date('2026-12-10T14:00Z'), fim: new Date('2026-12-10T15:00Z') }), false)
  assert.equal(sobrepoe(a, { inicio: new Date('2026-12-10T13:59Z'), fim: new Date('2026-12-10T15:00Z') }), true)
  assert.equal(sobrepoe(a, { inicio: new Date('2026-12-10T12:00Z'), fim: new Date('2026-12-10T16:00Z') }), true)
})

test('intervalo: sem fim dura 1 hora', () => {
  const i = intervalo(new Date('2026-12-10T13:00Z'))
  assert.equal(iso(i.fim), '2026-12-10T14:00:00.000Z')
})

test('conflitos: devolve só os que cruzam, em ordem de início', () => {
  const existentes = [
    bloco('tarde', '2026-12-10T18:00Z', '2026-12-10T19:00Z'),
    bloco('almoco', '2026-12-10T15:00Z', '2026-12-10T16:30Z'),
    bloco('cedo', '2026-12-10T14:30Z', '2026-12-10T15:15Z'),
  ]
  const r = conflitos(intervalo(new Date('2026-12-10T15:00Z')), existentes)
  assert.deepEqual(r.map((b) => b.id), ['cedo', 'almoco'])
})

test('validarCompromisso: monta o compromisso e aplica padrões', () => {
  const r = validarCompromisso({ titulo: ' Dentista ', inicio: '2026-12-10T14:00' }, FUSO)
  assert.ok(r.ok)
  assert.equal(r.valor.titulo, 'Dentista')
  assert.equal(r.valor.fim, null)
  assert.equal(r.valor.forcar, false)
  assert.equal(r.valor.avisar, false)
})

test('validarCompromisso: fim antes do início é erro', () => {
  const r = validarCompromisso({ titulo: 'X', inicio: '2026-12-10T14:00', fim: '2026-12-10T13:00' }, FUSO)
  assert.equal(r.ok, false)
})

test('validarCompromisso: título obrigatório', () => {
  assert.equal(validarCompromisso({ inicio: '2026-12-10T14:00' }, FUSO).ok, false)
  assert.equal(validarCompromisso('texto', FUSO).ok, false)
})

test('validarTarefa: só o título é obrigatório', () => {
  const r = validarTarefa({ titulo: 'Responder orientador' }, FUSO)
  assert.ok(r.ok)
  assert.equal(r.valor.tipo, 'tarefa')
  assert.equal(r.valor.prioridade, 'normal')
  assert.equal(r.valor.prazo, null)
  assert.equal(r.valor.prazo_dia_inteiro, false)
})

test('validarTarefa: prazo só com data marca dia inteiro', () => {
  const r = validarTarefa({ titulo: 'Entregar relatório', tipo: 'entrega', prazo: '2026-12-12' }, FUSO)
  assert.ok(r.ok)
  assert.equal(r.valor.prazo_dia_inteiro, true)
})

test('validarTarefa: recusa tipo e prioridade fora da lista', () => {
  assert.equal(validarTarefa({ titulo: 'X', tipo: 'evento' }, FUSO).ok, false)
  assert.equal(validarTarefa({ titulo: 'X', prioridade: 'urgente' }, FUSO).ok, false)
  assert.equal(validarTarefa({ titulo: 'X', avisar: 'sim' }, FUSO).ok, false)
})

test('tarefaOcupaAgenda: só prova/reunião com hora marcada', () => {
  const prova = validarTarefa({ titulo: 'Prova Redes', tipo: 'prova', prazo: '2026-12-10T10:00' }, FUSO)
  const provaDia = validarTarefa({ titulo: 'Prova Redes', tipo: 'prova', prazo: '2026-12-10' }, FUSO)
  const entrega = validarTarefa({ titulo: 'Entrega', tipo: 'entrega', prazo: '2026-12-10T10:00' }, FUSO)
  assert.ok(prova.ok && provaDia.ok && entrega.ok)
  assert.equal(tarefaOcupaAgenda(prova.valor), true)
  assert.equal(tarefaOcupaAgenda(provaDia.valor), false)
  assert.equal(tarefaOcupaAgenda(entrega.valor), false)
})

test('validarPeriodo: datas puras cobrem os dias inteiros', () => {
  const r = validarPeriodo({ de: '2026-12-10', ate: '2026-12-11' }, FUSO)
  assert.ok(r.ok)
  assert.equal(iso(r.valor.inicio), '2026-12-10T03:00:00.000Z')
  assert.equal(iso(r.valor.fim), '2026-12-12T03:00:00.000Z')
})

test('validarPeriodo: limita a janela', () => {
  assert.equal(validarPeriodo({ de: '2026-01-01', ate: '2026-12-31' }, FUSO).ok, false)
  assert.equal(validarPeriodo({ de: '2026-12-11', ate: '2026-12-10' }, FUSO).ok, false)
})

test('acharArea: ignora maiúsculas e acentos', () => {
  const areas = [{ nome: 'Faculdade' }, { nome: 'TCC' }, { nome: 'Pessoal' }]
  assert.equal(acharArea(areas, 'faculdade')?.nome, 'Faculdade')
  assert.equal(acharArea(areas, 'tcc')?.nome, 'TCC')
  assert.equal(acharArea(areas, 'Trabalho'), undefined)
})

test('segredoConfere: só o segredo exato passa', () => {
  assert.equal(segredoConfere('abc123', 'abc123'), true)
  assert.equal(segredoConfere('abc124', 'abc123'), false)
  assert.equal(segredoConfere('abc', 'abc123'), false)
  assert.equal(segredoConfere('abc1234', 'abc123'), false)
  assert.equal(segredoConfere('', 'abc123'), false)
  assert.equal(segredoConfere('qualquer', ''), false)
})
