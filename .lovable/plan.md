# Controle Financeiro — Plano da Fase 1 (Estrutura fundamental)

## O que li nos arquivos enviados

- **Controle Financeiro.PDF** (plano de contas, 4 páginas): cerca de 200 contas nos grupos 1, 2, 3 e 6, com as colunas Código, Descrição, Tipo (S/A), Moeda, Conta Superior, Nível e Natureza. Contas em BRL e três em USD.
- **Balancete 01.2026**: colunas Código, Descrição, Saldo Anterior, Débito, Crédito e Saldo Atual; passivo, patrimônio e receitas aparecem com sinal negativo.
- **Mercado Pago** (PDF de 28 páginas e XLSX com cerca de 400 linhas): resumo no topo e tabela com data, descrição, ID da operação, valor e saldo; no PDF as descrições quebram em mais de uma linha.
- **Banco Inter** (CSV com cerca de 50 movimentos e PDF de 4 páginas): CSV com ponto e vírgula, do mais recente para o mais antigo; no PDF as datas aparecem como títulos de grupo.
- **Acompanhamento Horas Natália.xlsx**: controle de horas de trabalho, sem relação com o sistema. Não será usado.

### Inconsistências já encontradas no plano de contas original

Nada disso será corrigido em silêncio; tudo aparecerá na tela de revisão da importação para você decidir.

- `1.01.01.01 Caixa` está com nível 5; pelo código seria nível 4.
- `3.01.01.06.0010 Viagens` está com natureza 0; as contas vizinhas usam 4.
- As contas `3.03.*` (Trabalhos Extra — Contabilidade) apontam como conta superior para contas `3.02.*` (Crochê).
- Há saltos de numeração (por exemplo, não existe `1.01.01.02.0003`); serão apenas informados.
- O balancete de 01/2026 usa códigos e nomes diferentes do plano em parte do grupo 3 (no balancete `3.01.01.05.0001` é Supermercado; no plano é Roupas e Supermercado é `3.01.01.03.0009`). Isso só afeta a importação de saldos de abertura (Fase 4) e será tratado lá, com revisão conta a conta.

## O que você terá ao final da Fase 1

1. **Entrada com conta Google.** No primeiro acesso é criada a sua entidade contábil ("Lucas Mariano — Pessoal") e você fica como proprietário. Sem entrar, nenhuma tela ou dado é acessível.
2. **Interface principal**: menu lateral recolhível com os cinco grupos da especificação (Visão Geral, Financeiro, Contabilidade, Cadastros, Configurações), seletor de entidade, modo claro e escuro, visual compacto em tons neutros com violeta como cor principal, fonte Inter, datas em DD/MM/AAAA e valores em R$ 1.250,35.
3. **Plano de Contas**
   - Árvore expansível, pesquisa por código ou descrição, filtros por natureza, nível, tipo e situação.
   - Cadastro, edição e inativação direto na árvore, com sugestão do próximo código livre.
   - Regras: código único por entidade, conta superior obrigatória e existente, nível coerente com o código, só contas analíticas podem ser usadas em classificação, exclusão bloqueada quando houver movimento.
   - Importação em PDF, CSV, XLS e XLSX com prévia, mapeamento de colunas e tela de revisão das inconsistências antes de confirmar. O leitor de PDF será validado com o seu arquivo.
4. **Contas Bancárias**: todos os campos da especificação, vínculo obrigatório com uma conta analítica, várias contas por instituição, cor ou ícone, saldo inicial apenas como referência de conciliação.
5. **Fornecedores e Clientes**: cadastro unificado, pesquisa por nome, aviso de possível duplicidade (nome parecido ou mesmo CPF/CNPJ), categoria e referência padrão.
6. **Categorias Financeiras**: nome amigável vinculado a uma conta analítica (de resultado ou patrimonial) e geração em lote a partir das contas analíticas que você selecionar.
7. **Estrutura de dados completa** das 24 tabelas da especificação, já com as travas contábeis no próprio banco, para que as próximas fases só precisem das telas e dos leitores de arquivo.

As telas das fases seguintes (Extratos, Movimentações, Importações, Lançamentos, Conciliação, Balancete, DRE, Regras, Saldos de Abertura, Períodos, Histórico, Dashboard) aparecerão no menu marcadas como **"Pendente de implementação — Fase N"**, sem botões falsos nem números fictícios.

## Dados reais e privacidade

- Seus arquivos não serão copiados para o código nem usados como dados de demonstração.
- O plano de contas entra pela tela de importação, dentro da sua entidade, depois que você revisar as inconsistências.
- Os testes automatizados usam apenas dados fictícios.

## Ordem de construção

1. Ativar o Lovable Cloud e a entrada com Google.
2. Criar a estrutura de dados, as permissões por entidade e as travas contábeis.
3. Montar a interface principal (menu, tema, formatação brasileira, telas pendentes).
4. Plano de Contas: árvore, cadastro, validações e importação com revisão.
5. Contas Bancárias, Fornecedores e Clientes, Categorias Financeiras.
6. Testes e conferência no app: importar o seu plano de contas em ambiente privado e verificar a contagem de contas e as inconsistências listadas acima.

## Fases seguintes (um plano por fase)

- **Fase 2 — Importação bancária**: leitores do Inter (CSV, PDF) e do Mercado Pago (XLSX, PDF), OFX, mapeamento manual de colunas, duplicidades, validação de saldos e tela de Extratos.
- **Fase 3 — Financeiro e contábil**: classificação em planilha, regras automáticas, rateios, transferências, lançamentos automáticos e manuais.
- **Fase 4 — Relatórios**: conciliação, balancete, DRE, saldos de abertura, exportações.
- **Fase 5 — Complementares**: dashboard, múltiplas moedas, encerramento de períodos, auditoria, desempenho.

## Detalhes técnicos

- **Stack**: projeto atual (TanStack Start, React, TypeScript, Tailwind, shadcn/ui) com Lovable Cloud (PostgreSQL, autenticação, armazenamento privado, funções de servidor).
- **Tabelas** (todas com `entity_id`, chaves estrangeiras, `created_at`/`updated_at`): entities, entity_members, chart_of_accounts (autorrelacionamento `parent_id`, único `(entity_id, code)`), bank_accounts, import_batches, imported_files, bank_transactions, transaction_sources, financial_transactions, financial_splits, contacts, financial_categories, classification_rules, journal_entries, journal_entry_lines, financial_journal_links, transfer_matches, reconciliations, reconciliation_items, accounting_periods, attachments, exchange_rates, audit_logs, user_settings.
- **Valores**: `numeric(18,2)` para dinheiro, `numeric(18,8)` para taxas de câmbio; datas em `date`/`timestamptz`. No frontend, valores trafegam como texto decimal, sem ponto flutuante.
- **Permissões**: papéis em tabela própria (`entity_members.role`: owner, admin, editor, viewer), função `is_entity_member(entity_id, min_role)` do tipo security definer, RLS em todas as tabelas, GRANTs explícitos para `authenticated` e `service_role`, nenhum acesso para `anon`. Bucket de armazenamento privado com caminho por entidade.
- **Travas contábeis no banco** (sem tela nesta fase):
  - partida só em conta analítica e ativa; débito e crédito não negativos e nunca ambos preenchidos;
  - lançamento só pode ser confirmado se a soma dos débitos for igual à dos créditos (função `post_journal_entry`, atômica);
  - chave de idempotência única por entidade em `journal_entries`;
  - bloqueio de inclusão, alteração e exclusão em período encerrado;
  - conta com partidas não pode ser excluída nem virar sintética;
  - gatilho de auditoria (usuário, data, valor anterior e posterior) nos cadastros e lançamentos.
- **Importação do plano de contas**: leitura do arquivo no servidor (texto do PDF remontado em linhas pelo padrão do código; CSV/XLS/XLSX com mapeamento de colunas), validação de código × nível × conta superior × natureza, resultado gravado só após confirmação na tela de revisão.
- **Testes** (dados fictícios): validação de hierarquia e código, detecção das inconsistências de importação, recusa de lançamento desequilibrado, recusa de partida em conta sintética, isolamento entre entidades.

## Ideias opcionais

- Convite de outros usuários para a mesma entidade.
- Código reduzido gerado automaticamente para as contas analíticas.
