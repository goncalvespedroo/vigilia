# Vigília — Sistema de Operações

Gerenciador de tarefas pessoal (PWA): operações, tarefas em Kanban/Checklist, tela Hoje,
equipe com cobrança por WhatsApp, reuniões com pauta e ata. React + Vite + TypeScript + Supabase.

## Rodar localmente

```bash
npm install
cp .env.example .env   # preencha com a URL e a chave pública do Supabase
npm run dev            # http://localhost:5173
```

## Banco (Supabase)

Migrações versionadas em `supabase/migrations/`. Com a CLI linkada ao projeto:

```bash
npx supabase db push --remote
```

## Publicação (Cloudflare Pages)

- Build: `npm run build` · saída: `dist` · Node 22 (`.nvmrc`)
- Variáveis de ambiente: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_VAPID_PUBLIC_KEY`
- Cabeçalhos de cache e segurança em `public/_headers`
- No Supabase, adicione a URL publicada em *Authentication → URL Configuration*

## Notificações push (opcional)

Função em `supabase/functions/lembretes`. Secrets em `supabase/functions/.env` (fora do git; modelo em `.env.example`).

```bash
npx supabase secrets set --env-file supabase/functions/.env
npx supabase functions deploy lembretes --no-verify-jwt --use-api
```

Depois, uma única vez, grave no Vault a URL da função e o segredo do agendador
(`vigilia_url_funcao` e `vigilia_cron_secret` — ver a migração `*_push_lembretes.sql`).

## Agentes externos (opcional)

Função em `supabase/functions/agentes`: deixa agentes (OpenBot etc.) criarem avisos no Kanban e
compromissos na agenda sem a sua senha. Não precisa de migração.

### Como o fluxo funciona

```mermaid
flowchart TD
    P([Pedro]) -->|"conta algo: 'tenho dentista quinta 14h'<br/>ou pede para olhar os e-mails"| J[Agente chefe<br/>Jones Hilton]
    J -->|compromisso| AG[Agente de agenda]
    J -->|e-mail| EM[Agente de e-mail]
    EM -->|lê a caixa e escreve rascunhos| GM[(Gmail)]
    EM -->|"não consegue resolver sozinho"| F
    AG -->|"faltou data ou hora?"| PERG[Pergunta ao Pedro] --> AG
    AG --> F

    subgraph V[Vigília · Edge Function agentes]
        F{{"POST /functions/v1/agentes<br/>header x-vigilia-agente"}} --> S{Segredo confere?}
        S -->|não| E401[401 · nada é gravado]
        S -->|sim| VAL{Dados válidos?}
        VAL -->|não| E400[400 · explica o que corrigir]
        VAL -->|criar_tarefa| T{Prova ou reunião<br/>com hora marcada?}
        VAL -->|criar_compromisso| C{Cruza outro<br/>compromisso?}
        VAL -->|listar_compromissos| L[Devolve a agenda do período]
        T -->|não| GT[(Grava em tarefas)]
        T -->|sim| C2{Cruza outro<br/>compromisso?}
        C2 -->|não| GT
        C -->|não| GR[(Grava em reunioes)]
        C -->|"sim, sem forcar"| E409[409 · não salva<br/>devolve os conflitos]
        C2 -->|"sim, sem forcar"| E409
    end

    E409 --> AV[Agente mostra os dois<br/>compromissos ao Pedro]
    AV -->|"manter os dois"| F2[Reenvia com forcar: true] --> F
    AV -->|remarcar ou cancelar| AG
    GT --> K[Kanban, Hoje e Calendário<br/>atualizam em tempo real]
    GR --> K
    GT -. "avisar: true" .-> PUSH[Push no PC e no celular]
    GR -. "avisar: true" .-> PUSH
```

O que fica com quem:

- **Agentes** entendem o pedido, perguntam o que faltar e decidem o que registrar.
- **Função** valida, confere conflito de horário (em código, sem depender do modelo) e grava em seu nome.
- **Vigília** mostra tudo e dispara os lembretes de sempre (1h antes, véspera de prova, resumo das 7h30).

```bash
# em supabase/functions/.env: VIGILIA_AGENTES_SECRET (openssl rand -hex 32) e VIGILIA_AGENTES_USER_ID
npx supabase secrets set --env-file supabase/functions/.env
npx supabase functions deploy agentes --no-verify-jwt --use-api
npm test   # regras de data e conflito
```

Chamada: `POST https://<ref>.supabase.co/functions/v1/agentes`, header `x-vigilia-agente: <segredo>`,
corpo JSON com `acao`:

| acao | campos | o que faz |
| --- | --- | --- |
| `criar_tarefa` | `titulo`\*, `descricao`, `tipo`, `prioridade`, `prazo`, `area`, `agente`, `avisar`, `forcar` | Cria tarefa. Prova/reunião com hora passa pela checagem de conflito. |
| `criar_compromisso` | `titulo`\*, `inicio`\*, `fim`, `local`, `area`, `agente`, `avisar`, `forcar` | Cria em Reuniões. Sem `fim`, conta 1 hora. |
| `listar_compromissos` | `de`\*, `ate`\* (até 62 dias) | Reuniões agendadas + provas/reuniões com hora no período. |
| `listar_areas` | — | Nomes de área aceitos em `area`. |

- Datas: `2026-12-10` (dia inteiro), `2026-12-10T14:30` (hora local, fuso `VIGILIA_AGENTES_FUSO`) ou ISO com fuso.
- Conflito: responde **409** com a lista `conflitos` e **não salva**. Reenvie com `"forcar": true` para manter mesmo assim.
- `avisar: true` manda push para os seus dispositivos (usa as chaves VAPID já configuradas).
- Quem criou fica registrado na descrição da tarefa ou na ata do compromisso.

```bash
curl -s -X POST "$URL/functions/v1/agentes" -H "x-vigilia-agente: $SEGREDO" -H 'Content-Type: application/json' \
  -d '{"acao":"criar_compromisso","titulo":"Dentista","inicio":"2026-12-10T14:00","area":"Pessoal","agente":"Agenda"}'
```
