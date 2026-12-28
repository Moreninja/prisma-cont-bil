# Prisma Contábil — Diretrizes do Repositório

## Fluxo de desenvolvimento e stack
- **Ambiente**: desenvolvimento conduzido com **Google AI Studio** (app/frontend/integração) e **ChatGPT** (apoio de backend/regras/revisões). Este projeto **não usa mais Lovable, Supabase nem Drizzle**.
- **Stack**: React 19, TypeScript (`strict` + `exactOptionalPropertyTypes`), Vite 8, TanStack Start / TanStack Router / TanStack Query, Tailwind CSS v4 e shadcn/ui.
- **Pacotes**: use exclusivamente **`npm`** e mantenha **`package-lock.json`** atualizado (Node `>=20`, npm `>=10`). Não adicione `bun.lock`, `pnpm-lock.yaml` ou `yarn.lock`.
- **Arquivos gerados**: não edite manualmente arquivos gerados automaticamente (ex.: `src/routeTree.gen.ts`).

## Backend e Firebase
- **Backend real**: **Firebase Authentication (Google)** + **Cloud Firestore** (configurado em `firebase-applet-config.json`, `firebase.json`, `firestore.rules` e `firestore.indexes.json`).
- **Banco Firestore**: sempre inicialize com `firestoreDatabaseId` explícito de `firebase-applet-config.json` (nunca dependa de `(default)`).
- **Segurança e segredos**: nunca versione `.env` ou segredos no repositório. O `.gitignore` ignora `.env*` mantendo apenas `!.env.example` (somente placeholders sem valores reais).
- **Regras do Firestore**: qualquer alteração em `firestore.rules` deve manter o princípio do menor privilégio, passar pelo ESLint de regras de segurança e pelos testes (`src/test/firestore.rules.test.ts`), e ser revisada antes de publicar.

## Regras de integridade contábil e de interface
- **Partidas dobradas em centavos inteiros**: todo cálculo monetário usa centavos inteiros (`cents`), garantindo `Débito === Crédito`, estornos auditáveis e respeito a períodos fechados.
- **Preservação de dados existentes**: nunca apague nem migre destrutivamente registros existentes no Firestore sem autorização explícita do usuário.
- **Feedback honesto**:
  - Não use `window.alert()`, `window.confirm()` ou `window.prompt()`; use diálogos próprios (`ConfirmDialog` / `PromptDialog`).
  - Nenhuma ação pode exibir toast de sucesso antes da gravação confirmada (com releitura/verificação em operações críticas) e invalidação do cache.
  - Ações bloqueadas (ocupado ou sem permissão de edição) devem avisar o usuário em vez de falhar em silêncio.
- **Erro ≠ estado vazio**: falhas de leitura no Firestore devem exibir estado de erro (`QueryErrorState` / `role="alert"`) com ação **"Tentar novamente"**, nunca mensagens de "nenhum registro encontrado".
- **Títulos, extratos e plano de contas**:
  - Títulos a pagar/receber exigem conta transitória configurada, geram provisão contábil na competência, liquidam contra a transitória sem duplicidade e estornam provisões em cancelamento/exclusão/edição.
  - Movimentações já contabilizadas isoladamente não podem ser vinculadas a títulos provisionados sem estorno prévio.
  - Movimentações bancárias conciliadas, contabilizadas ou vinculadas não podem ser marcadas como ignoradas.
  - Contas novas ou importadas no plano de contas devem manter coerência entre grupo/código, conta pai e natureza.
  - Cards de resumo devem refletir os filtros ativos da tela, e filtros de período devem validar datas calendário sem lançar exceções.

## Validação obrigatória antes de concluir alterações
Execute sempre:
```bash
npm test
npx tsc --noEmit
npm run lint
npm run build
```
