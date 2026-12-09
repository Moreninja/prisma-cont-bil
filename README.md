# Prisma Contábil

PROJETO — SISTEMA INTEGRADO DE GESTÃO CONTÁBIL E FINANCEIRA

1. Objetivo do projeto

Desenvolva uma aplicação web completa de gestão contábil e financeira, denominada inicialmente Controle Financeiro, em português brasileiro, com interface moderna, profissional, responsiva, intuitiva e voltada à produtividade.

O sistema deverá funcionar inicialmente para gestão financeira e contábil pessoal, mas sua arquitetura deverá permitir a futura utilização por empresas e múltiplas entidades contábeis.

Diferentemente dos sistemas financeiros tradicionais, que trabalham exclusivamente com receitas e despesas pelo regime de caixa, este sistema deverá possuir uma estrutura contábil completa, baseada no método das partidas dobradas, permitindo o controle patrimonial e a apuração de resultados pelo regime de competência.

A principal fonte de informações será a importação de extratos bancários, que serão classificados financeiramente e posteriormente convertidos em lançamentos contábeis.

Também deverá ser possível realizar lançamentos contábeis manuais, independentemente da existência de movimentação bancária.

Utilize os arquivos anexados como referência para o desenvolvimento dos layouts de importação, do plano de contas e dos relatórios contábeis.

Não desenvolva apenas um protótipo visual. Implemente funcionalidades reais, banco de dados persistente, operações CRUD, relacionamentos entre tabelas, validações, cálculos e atualização integrada dos relatórios.

---

2. Arquitetura e tecnologias

Utilize preferencialmente:

- React;
- TypeScript;
- Tailwind CSS;
- Shadcn/UI;
- Supabase ou infraestrutura equivalente com PostgreSQL;
- Sistema de autenticação;
- Armazenamento privado dos arquivos importados;
- Funções de backend para processamento de arquivos e operações contábeis;
- Row Level Security (RLS) para isolamento dos dados.

Todos os dados deverão ser persistidos no banco de dados.

Utilize tipos decimais de precisão fixa para valores monetários, evitando erros de arredondamento decorrentes do uso de números de ponto flutuante.

As datas deverão ser armazenadas em formato padronizado e apresentadas ao usuário no formato DD/MM/AAAA.

Os valores monetários deverão seguir a formatação brasileira, como R$ 1.250,35.

Estruture o sistema de forma modular, permitindo a implementação de novas funcionalidades sem comprometer os módulos existentes.

---

3. Menu de navegação

Crie um menu lateral recolhível, organizado da seguinte forma:

VISÃO GERAL

- Dashboard

FINANCEIRO

- Extratos Bancários
- Movimentações Financeiras
- Importações

CONTABILIDADE

- Lançamentos Contábeis
- Conciliação de Saldos
- Balancete
- Demonstração do Resultado — DRE

CADASTROS

- Plano de Contas
- Contas Bancárias
- Fornecedores e Clientes
- Categorias Financeiras
- Regras de Classificação

CONFIGURAÇÕES

- Saldos de Abertura
- Períodos Contábeis
- Histórico de Alterações
- Configurações Gerais

O menu deverá permitir navegação rápida entre todos os módulos, mantendo os filtros selecionados quando apropriado.

---

4. Plano de contas

Implemente um módulo completo de cadastro e gerenciamento do plano de contas contábil.

Utilize o arquivo “Controle Financeiro.PDF” como referência para a estrutura inicial.

Cada conta contábil deverá possuir os seguintes campos:

- Identificador interno único;
- Código contábil;
- Código reduzido opcional;
- Descrição;
- Tipo: sintética ou analítica;
- Conta superior;
- Nível hierárquico;
- Natureza;
- Moeda;
- Situação: ativa ou inativa;
- Permissão para utilização na classificação financeira;
- Data de criação;
- Data da última alteração.

O plano de contas deverá respeitar a seguinte estrutura principal:

Código| Grupo
1| Ativo
2| Passivo e Patrimônio Líquido
3| Contas de Resultado
6| Contas Auxiliares

Preserve as descrições e os códigos existentes no plano de contas original.

Exemplo de estrutura hierárquica:

- 1 — ATIVO
  - 1.01 — CIRCULANTE
    - 1.01.01 — DISPONÍVEL
      - 1.01.01.02 — Bancos Conta Depósitos
        - 1.01.01.02.0001 — Nubank
        - 1.01.01.02.0002 — Inter
        - 1.01.01.02.0004 — Rico
        - 1.01.01.02.0005 — XP
        - 1.01.01.02.0006 — Rico Conta Investimento
        - 1.01.01.02.0007 — XP Conta Investimento
        - 1.01.01.02.0008 — Conta Caju
        - 1.01.01.02.0009 — Mercado Pago
        - 1.01.01.02.0010 — Transferência entre Contas
        - 1.01.01.02.0011 — XP Conta Investimento Global

Regras obrigatórias

- Apenas contas analíticas poderão receber lançamentos contábeis.
- Contas sintéticas deverão consolidar automaticamente os valores das contas subordinadas.
- Não permitir a exclusão de contas que possuam movimentações.
- Permitir a inativação de contas que não sejam mais utilizadas.
- Impedir códigos duplicados dentro da mesma entidade.
- Validar a hierarquia e a existência da conta superior.
- Identificar inconsistências entre o código, o nível e a conta superior durante a importação.
- Não corrigir silenciosamente inconsistências encontradas no plano de contas original. Apresentar uma tela de revisão antes da confirmação.

Interface

Apresente o plano de contas em formato de árvore hierárquica, com possibilidade de expandir e recolher os grupos.

Disponibilize pesquisa por código ou descrição, filtros por natureza, nível, tipo e situação.

Permita cadastrar novas contas diretamente na estrutura hierárquica.

Implemente importação de plano de contas em PDF, CSV, XLS e XLSX, com visualização prévia e mapeamento de campos.

---

5. Cadastro de contas bancárias

Cada conta bancária deverá obrigatoriamente estar vinculada a uma conta contábil analítica do plano de contas.

Os campos do cadastro deverão incluir:

- Nome da instituição;
- Nome personalizado da conta;
- Código do banco;
- Agência;
- Número da conta;
- Tipo de conta;
- Moeda;
- Conta contábil vinculada;
- Saldo inicial bancário, quando necessário;
- Data de referência do saldo inicial;
- Situação;
- Cor ou ícone de identificação.

Uma mesma instituição financeira poderá possuir diversas contas, como conta corrente, conta de investimentos e reservas financeiras.

Exemplos de vinculação:

Instituição| Conta contábil
Nubank| 1.01.01.02.0001
Inter| 1.01.01.02.0002
Rico| 1.01.01.02.0004
XP| 1.01.01.02.0005
Mercado Pago| 1.01.01.02.0009
Rico Investimentos| 1.01.01.02.0006
XP Investimentos| 1.01.01.02.0007

Permita cadastrar outras instituições sem necessidade de modificar o código-fonte do sistema.

---

6. Importação de extratos bancários

Desenvolva um módulo robusto de importação de extratos nos seguintes formatos:

- PDF;
- XLS;
- XLSX;
- CSV;
- OFX.

A importação deverá funcionar por upload de arquivos, inclusive por meio de arrastar e soltar, permitindo importar múltiplos arquivos simultaneamente.

6.1. Processo de importação

O processo deverá ocorrer em etapas:

1. Seleção dos arquivos.
2. Identificação do banco e da conta bancária.
3. Extração das informações.
4. Padronização dos dados.
5. Identificação de possíveis duplicidades.
6. Validação dos saldos.
7. Visualização prévia.
8. Correção ou confirmação pelo usuário.
9. Gravação definitiva.
10. Disponibilização das movimentações para classificação financeira.

O sistema deverá apresentar informações como quantidade de registros identificados, período abrangido, total de entradas, total de saídas, saldo inicial, saldo final e possíveis inconsistências.

6.2. Identificação dos bancos

Sempre que possível, identifique automaticamente:

- Instituição financeira;
- Agência;
- Conta;
- Período do extrato;
- Moeda;
- Saldo inicial;
- Saldo final.

Quando não for possível identificar a instituição ou a conta bancária, solicite a seleção manual pelo usuário.

Implemente interpretadores específicos por instituição financeira, com possibilidade de cadastrar novos layouts futuramente.

6.3. Estrutura do Mercado Pago

Utilize como referência os arquivos PDF e XLSX do Mercado Pago anexados.

O PDF possui os seguintes campos:

- Data;
- Descrição;
- ID da operação;
- Valor;
- Saldo.

O XLSX apresenta informações resumidas no início do arquivo e posteriormente uma tabela com as seguintes colunas:

Campo original| Campo padronizado
RELEASE_DATE| Data
TRANSACTION_TYPE| Descrição
REFERENCE_ID| Identificador da operação
TRANSACTION_NET_AMOUNT| Valor
PARTIAL_BALANCE| Saldo

O cabeçalho também poderá conter:

- INITIAL_BALANCE;
- CREDITS;
- DEBITS;
- FINAL_BALANCE.

Trate adequadamente descrições divididas em múltiplas linhas, cabeçalhos repetidos, reservas financeiras, resgates, rendimentos, PIX, pagamentos de cartão e operações de investimentos.

6.4. Estrutura do Banco Inter

Utilize como referência os arquivos CSV e PDF do Banco Inter anexados.

O CSV apresenta informações da conta e do período antes do cabeçalho da tabela.

A estrutura de movimentações é:

Campo original| Campo padronizado
Data Lançamento| Data
Histórico| Tipo da movimentação
Descrição| Descrição complementar
Valor| Valor
Saldo| Saldo após movimentação

O CSV utiliza ponto e vírgula como delimitador e valores monetários no padrão brasileiro.

Os registros podem estar ordenados do mais recente para o mais antigo.

No PDF, as datas podem aparecer como títulos de grupos de movimentações, como “6 de Fevereiro de 2026”, devendo ser associadas corretamente a todas as transações daquele grupo.

Preserve a sequência original das movimentações dentro de cada dia e considere o sentido de ordenação do arquivo.

Não interprete saldos diários, cabeçalhos ou rodapés como movimentações financeiras.

6.5. Outros formatos

Para arquivos OFX, extraia os campos disponíveis, especialmente:

- BANKID;
- BRANCHID;
- ACCTID;
- CURDEF;
- DTPOSTED;
- TRNAMT;
- FITID;
- TRNTYPE;
- NAME;
- MEMO;
- LEDGERBAL.

Para arquivos CSV, XLS e XLSX de layouts desconhecidos, disponibilize uma ferramenta de mapeamento manual de colunas.

Permita salvar esse mapeamento como modelo reutilizável.

Para arquivos PDF, utilize extração de texto estruturado e, quando necessário, OCR para documentos digitalizados.

Movimentações cuja extração apresentar baixa confiabilidade deverão ser sinalizadas para revisão manual, sem inventar informações ausentes.

6.6. Padronização das movimentações

Independentemente do formato original, todos os registros deverão ser convertidos para uma estrutura comum contendo:

- ID interno;
- Conta bancária;
- Data da movimentação;
- Sequência da movimentação;
- Descrição original;
- Histórico original;
- Descrição complementar;
- Identificador externo da operação;
- Valor com sinal;
- Tipo: entrada ou saída;
- Saldo informado pelo banco;
- Moeda;
- Arquivo de origem;
- Página ou linha de origem, quando disponível;
- Data da importação;
- Status de processamento.

Preserve os dados originais para auditoria.

6.7. Prevenção de duplicidades

O sistema deverá identificar possíveis duplicidades considerando:

- Hash do arquivo;
- Instituição;
- Conta bancária;
- Identificador externo;
- Data;
- Valor;
- Descrição normalizada;
- Saldo após movimentação;
- Sequência da transação.

O mesmo extrato poderá ser importado em PDF e posteriormente em XLSX ou CSV. O sistema deverá reconhecer as movimentações equivalentes, evitando contabilização duplicada.

Não considere automaticamente como duplicadas todas as movimentações que possuam mesma data, valor, descrição ou identificador externo, pois poderão existir operações legítimas com essas características.

Quando houver dúvida, apresente as ocorrências para revisão.

6.8. Validação de saldos

Valide a seguinte equação:

Saldo inicial + Entradas − Saídas = Saldo final.

Quando disponível, valide também o saldo de cada movimentação em relação ao saldo imediatamente anterior.

Apresente divergências de forma clara, informando a diferença encontrada e os registros potencialmente relacionados.

Não ajuste valores ou exclua movimentações automaticamente para fazer os saldos coincidirem.

---

7. Visualização de extratos bancários

Crie uma tela destinada exclusivamente à visualização dos dados bancários importados.

Esta tela deverá representar o extrato original, independentemente das classificações financeiras e dos lançamentos contábeis.

Indicadores superiores

- Saldo inicial;
- Total de entradas;
- Total de saídas;
- Movimentação líquida;
- Saldo final;
- Quantidade de movimentações.

Filtros

- Conta bancária;
- Instituição financeira;
- Data inicial;
- Data final;
- Entradas ou saídas;
- Intervalo de valores;
- Descrição;
- Status de classificação;
- Arquivo de origem.

Colunas da tabela

- Data;
- Conta bancária;
- Histórico;
- Descrição original;
- Identificador da operação;
- Entrada;
- Saída;
- Saldo;
- Status;
- Ações.

Entradas deverão ser destacadas em verde discreto e saídas em vermelho discreto.

Permita alternar entre uma coluna única de valor com sinal e colunas separadas de entrada e saída.

Ao clicar em uma movimentação, apresente seus detalhes, o arquivo de origem, sua classificação financeira e os lançamentos contábeis relacionados.

Os dados originais do extrato não deverão ser alterados automaticamente por modificações financeiras ou contábeis.

---

8. Cadastro de fornecedores e clientes

Crie um cadastro unificado de pessoas e entidades relacionadas às movimentações financeiras.

Campos:

- Nome ou razão social;
- Nome de identificação;
- CPF ou CNPJ, opcional;
- Tipo: pessoa física ou jurídica;
- Classificação: fornecedor, cliente, ambos ou outros;
- Categoria financeira padrão;
- Referência padrão;
- Observações;
- Situação.

Permita cadastrar um novo fornecedor ou cliente diretamente na tela de classificação financeira, sem necessidade de sair da movimentação.

Implemente pesquisa por nome e identificação de possíveis cadastros duplicados.

---

9. Categorias financeiras

As categorias financeiras deverão estar diretamente relacionadas às contas analíticas do plano de contas.

Uma categoria poderá possuir um nome mais amigável para utilização no módulo financeiro, mas deverá obrigatoriamente estar vinculada a uma conta contábil.

Exemplos:

Categoria financeira| Conta contábil vinculada
Supermercado| 3.01.01.05.0001
Internet| 3.01.01.03.0002
Restaurantes| 3.01.01.06.0001
Salário| 3.01.01.01.0001
Rendimentos Financeiros| 3.01.01.07.0001
Cashback| 3.01.01.07.0004
Pagamento de Cartão Nubank| 2.01.01.01.0001
Transferência entre Contas| 1.01.01.02.0010
Cofrinho Mercado Pago| 1.01.01.03.0006

As categorias não deverão estar limitadas às contas de resultado. Também poderão estar vinculadas a contas patrimoniais.

Isso permitirá registrar corretamente aplicações financeiras, pagamentos de obrigações, empréstimos, recebimentos de direitos e transferências internas.

Permita gerar automaticamente categorias a partir das contas analíticas selecionadas pelo usuário.

---

10. Movimentações financeiras

Esta será uma das principais telas operacionais do sistema.

Todas as movimentações importadas dos extratos deverão aparecer automaticamente nesta área para classificação.

A interface deverá ser semelhante a uma planilha eletrônica, permitindo edição rápida e navegação pelo teclado.

Colunas

- Data da movimentação;
- Data de competência;
- Conta bancária;
- Descrição original do banco;
- Fornecedor ou cliente;
- Categoria financeira;
- Conta contábil correspondente;
- Referência;
- Valor;
- Tipo;
- Status;
- Ações.

Os principais campos que o usuário deverá preencher serão:

Fornecedor/Cliente: identificação da contraparte da movimentação.

Categoria: natureza da movimentação financeira, vinculada a uma conta analítica.

Referência: descrição complementar da finalidade da operação, como competência, documento, contrato ou identificação específica.

Exemplo:

Campo| Informação
Data| 10/01/2026
Banco| Mercado Pago
Descrição original| Pagamento com QR Pix
Fornecedor| Turbo Net
Categoria| Internet
Referência| Mensalidade de janeiro/2026
Valor| -R$ 79,90

A data de competência deverá assumir inicialmente a data da movimentação, mas poderá ser alterada para fins de apropriação contábil, respeitando as regras do regime de competência.

Quando a competência for diferente da data do pagamento ou recebimento, permita utilizar contas intermediárias de direitos e obrigações para não alterar artificialmente a data da movimentação bancária.

Funcionalidades

- Edição diretamente nas células;
- Pesquisa com preenchimento automático;
- Classificação individual;
- Classificação em lote;
- Seleção de múltiplas movimentações;
- Preenchimento de categorias em massa;
- Copiar classificação de outra movimentação;
- Filtros avançados;
- Ordenação por coluna;
- Paginação;
- Cadastro rápido de fornecedores;
- Cadastro rápido de categorias;
- Rateio de movimentações;
- Anexação de comprovantes;
- Exportação para Excel e CSV.

Status das movimentações

- Pendente de classificação;
- Parcialmente classificada;
- Classificada;
- Contabilizada;
- Conciliada;
- Em revisão;
- Desconsiderada, mediante justificativa.

Os status de classificação, contabilização e conciliação deverão ser controlados separadamente no banco de dados, mesmo que sejam apresentados de forma simplificada na interface.

---

11. Classificação automática

Desenvolva um mecanismo de regras de classificação para reduzir o trabalho manual.

Permita cadastrar regras considerando:

- Descrição contém determinado texto;
- Descrição começa com determinado texto;
- Descrição corresponde exatamente a determinado texto;
- Instituição financeira;
- Conta bancária;
- Tipo de movimentação;
- Intervalo de valores;
- Fornecedor ou cliente.

Cada regra poderá preencher automaticamente:

- Fornecedor ou cliente;
- Categoria;
- Referência.

Exemplos:

Condição| Categoria sugerida
Descrição contém TURBO NET| Internet
Descrição contém SPOTIFY| Assinaturas
Descrição contém UBER| Táxi/Uber
Descrição contém RENDIMENTOS| Rendimentos Financeiros

Após classificar manualmente uma movimentação, ofereça a opção de criar uma regra para movimentações semelhantes.

As regras deverão possuir prioridade, situação e opção de aplicação retroativa.

Quando mais de uma regra for aplicável, respeite a prioridade definida.

Classificações ambíguas deverão ser apresentadas como sugestões, sem contabilização automática indevida.

---

12. Motor de contabilização automática

Esta é a principal regra de negócio do sistema.

Cada movimentação financeira classificada deverá gerar um lançamento contábil pelo método das partidas dobradas.

A conta bancária estará vinculada a uma conta contábil, e a categoria financeira estará vinculada à respectiva conta de contrapartida.

12.1. Movimentações de entrada

Para entradas bancárias:

- Débito: conta contábil vinculada ao banco.
- Crédito: conta contábil vinculada à categoria financeira.

Exemplo: recebimento de salário de R$ 3.000,00.

Conta| Débito| Crédito
Banco Inter| 3.000,00| 0,00
Salário Mensal| 0,00| 3.000,00

12.2. Movimentações de saída

Para saídas bancárias:

- Débito: conta contábil vinculada à categoria financeira.
- Crédito: conta contábil vinculada ao banco.

Exemplo: pagamento de internet de R$ 79,90.

Conta| Débito| Crédito
Internet| 79,90| 0,00
Mercado Pago| 0,00| 79,90

Essas regras deverão funcionar também quando a categoria estiver vinculada a uma conta patrimonial.

12.3. Momento da contabilização

Movimentações importadas inicialmente não deverão gerar lançamentos contábeis definitivos enquanto estiverem sem classificação.

Quando todos os campos obrigatórios estiverem preenchidos e a classificação for confirmada, o lançamento deverá ser gerado automaticamente.

Disponibilize a opção de confirmar e contabilizar várias movimentações simultaneamente.

Apresente alertas nos relatórios quando existirem movimentações financeiras pendentes de contabilização no período selecionado.

12.4. Histórico contábil

O histórico do lançamento deverá ser gerado automaticamente a partir dos dados financeiros.

Modelo:

[Tipo da operação] — [Fornecedor/Cliente] — [Referência]

Exemplo:

Pagamento referente a mensalidade de internet — Turbo Net — Janeiro/2026.

Permita personalizar o modelo de geração dos históricos.

12.5. Rateio

Permita dividir uma mesma movimentação financeira entre múltiplas categorias.

Exemplo: pagamento de R$ 250,00 dividido entre supermercado e farmácia.

Conta| Débito| Crédito
Supermercado| 200,00| 0,00
Farmácia| 50,00| 0,00
Conta bancária| 0,00| 250,00

O sistema deverá impedir a confirmação quando a soma dos rateios for diferente do valor total da movimentação.

---

13. Transferências entre contas próprias

Implemente tratamento específico para transferências entre contas pertencentes à mesma entidade.

Uma transferência entre contas próprias não representa receita nem despesa.

Exemplo: transferência de R$ 500,00 do Mercado Pago para o Banco Inter.

Lançamento direto:

Conta| Débito| Crédito
Banco Inter| 500,00| 0,00
Mercado Pago| 0,00| 500,00

Quando os dois extratos forem importados, o sistema deverá identificar que a saída de um banco corresponde à entrada em outro.

Considere:

- Valores iguais ou compatíveis;
- Datas próximas;
- Sentidos opostos;
- Identificação do titular;
- Descrição da movimentação;
- Contas bancárias distintas.

Apresente sugestões de correspondência para confirmação.

Quando as duas movimentações forem vinculadas diretamente, deverá existir apenas um lançamento contábil para a transferência.

Alternativamente, permita utilizar a conta transitória:

1.01.01.02.0010 — Transferência entre Contas.

Nesse caso, a saída será contabilizada contra a conta transitória e a entrada realizará sua baixa.

Não misture os dois métodos de contabilização para a mesma transferência.

Disponibilize uma visão de transferências pendentes de correspondência e dos saldos existentes na conta transitória.

Aplique lógica semelhante para aplicações e resgates financeiros, quando representarem apenas movimentações entre contas patrimoniais.

---

14. Lançamentos contábeis

Crie um módulo completo de escrituração contábil.

Os lançamentos deverão possuir duas origens principais:

- Automática: gerados pelas movimentações financeiras.
- Manual: incluídos diretamente pelo usuário.

Permita ainda lançamentos de abertura, ajustes, estornos e encerramento de resultado.

Campos do lançamento

- Número do lançamento;
- Data contábil;
- Competência;
- Origem;
- Histórico;
- Documento ou referência;
- Conta de débito;
- Conta de crédito;
- Valor;
- Fornecedor ou cliente, quando aplicável;
- Movimentação financeira de origem;
- Anexos;
- Usuário responsável;
- Data de criação;
- Data da última alteração;
- Situação.

Estruture internamente os lançamentos com um cabeçalho e múltiplas partidas contábeis, permitindo operações de primeira, segunda, terceira e quarta fórmulas.

Regras obrigatórias

- Todo lançamento confirmado deverá apresentar igualdade entre o total dos débitos e o total dos créditos.
- Apenas contas analíticas e ativas poderão receber lançamentos.
- Valores de débito e crédito deverão ser positivos em suas respectivas colunas.
- Lançamentos desequilibrados não poderão afetar os relatórios.
- Permita salvar lançamentos desequilibrados apenas como rascunhos.
- Permita duplicar lançamentos.
- Permita realizar estornos.
- Permita editar lançamentos em períodos abertos.
- Registre todas as alterações em histórico de auditoria.

Integração com o financeiro

Lançamentos originados das movimentações financeiras deverão permanecer vinculados aos registros de origem.

Ao alterar a classificação financeira, o sistema deverá atualizar o lançamento correspondente, sem gerar contabilização adicional duplicada.

Permita também editar a contrapartida contábil diretamente no módulo de lançamentos.

Quando essa alteração modificar a classificação financeira, sincronize os dados compatíveis entre os módulos.

Caso o lançamento seja modificado para uma estrutura mais complexa, apresente a movimentação financeira como vinculada a uma contabilização personalizada.

Não permita que uma edição contábil altere silenciosamente a data, o valor ou a descrição original do extrato bancário.

Se for necessário desvincular ou substituir uma contabilização automática, exija confirmação e mantenha o histórico da alteração.

Todos os lançamentos manuais confirmados deverão refletir imediatamente no balancete, na conciliação de saldos e na DRE, quando aplicável.

Visualização

Disponibilize duas formas de visualização:

1. Visão simplificada, com conta de débito, conta de crédito e valor.
2. Visão detalhada, com todas as partidas contábeis individualizadas.

Permita filtros por período, conta contábil, origem, histórico, fornecedor, valor e número do lançamento.

---

15. Conciliação de saldos contábeis

Desenvolva uma tela de conciliação baseada no conceito de Razão Contábil.

O objetivo será permitir ao usuário analisar a composição e a evolução do saldo de qualquer conta contábil.

Filtros principais

- Conta contábil;
- Data inicial;
- Data final;
- Origem dos lançamentos;
- Situação da conciliação.

Indicadores superiores

- Saldo anterior;
- Total de débitos;
- Total de créditos;
- Saldo atual;
- Saldo externo informado;
- Diferença de conciliação.

Tabela

Data| Lançamento| Histórico| Contrapartida| Débito| Crédito| Saldo acumulado| Status

O saldo acumulado deverá ser recalculado a cada lançamento, seguindo a ordem cronológica e a sequência contábil.

Utilize a seguinte equação:

Saldo atual = Saldo anterior + Débitos − Créditos.

Adote internamente a convenção de saldos devedores positivos e credores negativos.

Recursos de conciliação

- Marcar lançamentos como conciliados;
- Desmarcar conciliações;
- Selecionar múltiplos lançamentos;
- Inserir observações;
- Informar saldo externo de referência;
- Anexar documentos comprobatórios;
- Identificar diferenças;
- Consultar o histórico de conciliações;
- Visualizar os lançamentos de origem;
- Acessar diretamente a movimentação financeira relacionada.

Para contas bancárias, utilize o saldo do extrato importado como referência de conciliação na data correspondente, quando disponível.

Para outras contas patrimoniais, permita informar manualmente o saldo constante em documentos externos.

Quando uma movimentação já conciliada for alterada, invalide a respectiva conciliação e solicite nova revisão.

---

16. Balancete contábil

Desenvolva uma tela de balancete utilizando como referência visual e funcional o arquivo “Balancete Contábil 01.2026 - Lucas Mariano.pdf”.

O balancete deverá ser calculado diretamente a partir dos lançamentos contábeis confirmados.

Filtros

- Data inicial;
- Data final;
- Nível do plano de contas;
- Natureza;
- Grupo contábil;
- Contas sintéticas ou analíticas;
- Exibir contas sem movimentação;
- Exibir contas com saldo zero.

Estrutura

Código| Descrição| Saldo anterior| Débito| Crédito| Saldo atual

Regras de cálculo

Saldo anterior:

Soma de todos os débitos menos todos os créditos registrados antes da data inicial selecionada, incluindo os lançamentos de abertura.

Débito:

Soma dos débitos registrados entre a data inicial e a data final selecionadas, inclusive.

Crédito:

Soma dos créditos registrados entre a data inicial e a data final selecionadas, inclusive.

Saldo atual:

Saldo anterior + Débito − Crédito.

Contas sintéticas

Os valores das contas sintéticas deverão representar a soma das respectivas contas subordinadas.

Não duplique valores ao consolidar contas de diferentes níveis.

O balancete deverá possuir uma estrutura expansível, permitindo visualizar inicialmente os grandes grupos e expandir progressivamente as contas até o nível analítico.

Validações

Apresente indicadores de integridade contábil:

- Total geral de débitos;
- Total geral de créditos;
- Diferença entre débitos e créditos;
- Soma dos saldos contábeis;
- Quantidade de lançamentos pendentes;
- Quantidade de movimentações financeiras ainda não contabilizadas.

Calcule os totais gerais utilizando exclusivamente as partidas das contas analíticas, sem somar novamente as contas sintéticas.

Integração

Ao clicar em qualquer conta analítica do balancete, abra a visão de conciliação de saldos com a conta e o período automaticamente selecionados.

Permita exportar o balancete em PDF, XLSX e CSV.

---

17. Demonstração do Resultado — DRE

Crie uma visualização específica para a Demonstração do Resultado do Exercício.

A DRE deverá considerar exclusivamente as contas pertencentes ao grupo contábil 3, ou seja, contas cujo código seja igual a 3 ou comece com 3 seguido de ponto.

Não inclua contas patrimoniais dos grupos 1 e 2 nem contas auxiliares do grupo 6.

Estrutura

Preserve a organização hierárquica do plano de contas fornecido, incluindo os grupos existentes, como:

- Receitas;
- Deduções;
- Gastos mensais essenciais;
- Gastos mensais supérfluos;
- Despesas variáveis essenciais;
- Despesas variáveis supérfluas;
- Resultado financeiro;
- Resultado das atividades de crochê;
- Resultado dos trabalhos extras de contabilidade.

Não substitua o plano de contas original por uma estrutura genérica de DRE empresarial.

Utilize a hierarquia cadastrada para definir os agrupamentos e permita personalizar a apresentação dos grupos e subtotais.

Regra de cálculo

A DRE deverá apresentar exclusivamente a movimentação contábil do período selecionado, sem incorporar o saldo anterior acumulado.

Para cada conta de resultado:

Resultado = Créditos do período − Débitos do período.

Com essa convenção:

- Receitas serão normalmente apresentadas como positivas.
- Custos, despesas e deduções serão normalmente apresentados como negativos.
- Estornos e recuperações deverão reduzir os valores das respectivas contas.
- O resultado líquido representará a soma algébrica das movimentações das contas analíticas do grupo 3.

Quando existirem lançamentos de encerramento de resultado, exclua especificamente essas partidas do cálculo da DRE, para preservar o resultado operacional do período.

Não exclua ajustes ou estornos normais.

Modos de visualização

DRE do período

- Código;
- Descrição;
- Valor;
- Análise vertical.

DRE mensal comparativa

- Código;
- Descrição;
- Janeiro;
- Fevereiro;
- Março;
- Demais meses;
- Total acumulado;
- Média mensal.

DRE comparativa entre períodos

- Período atual;
- Período anterior;
- Variação absoluta;
- Variação percentual.

A análise vertical deverá utilizar uma base de receita configurável, com tratamento para divisões por zero.

Permita expandir ou recolher os grupos e acessar os lançamentos que compõem cada valor.

Disponibilize exportação em PDF e Excel.

---

18. Saldos de abertura

Crie um módulo destinado ao cadastramento dos saldos iniciais das contas contábeis.

Permita:

- Cadastro manual;
- Importação de saldos de um balancete anterior;
- Seleção da data de abertura;
- Visualização prévia;
- Validação dos saldos;
- Geração automática dos lançamentos de abertura.

O sistema poderá utilizar a conta:

6.02.01.01.0001 — Balanço de Abertura.

Os saldos de abertura deverão ser registrados por meio de lançamentos contábeis, evitando armazenar saldos patrimoniais independentes da escrituração.

Importe exclusivamente os saldos das contas analíticas, sem duplicar os valores das contas sintéticas.

O saldo final do balancete anterior poderá ser utilizado como saldo inicial da implantação, desde que a data de corte seja definida pelo usuário e não haja sobreposição com movimentos posteriormente importados.

O saldo bancário informado no cadastro de uma conta deverá servir como referência para conciliação, não podendo ser contabilizado novamente quando já estiver representado no lançamento de abertura.

A implantação deverá ser validada quanto ao equilíbrio das partidas contábeis.

---

19. Controle de múltiplas moedas

O plano de contas contém contas denominadas em BRL e USD.

Prepare o sistema para trabalhar com múltiplas moedas.

Cada movimentação em moeda estrangeira deverá permitir registrar:

- Moeda original;
- Valor original;
- Taxa de conversão;
- Valor convertido para a moeda funcional;
- Data da taxa de conversão.

A moeda funcional padrão deverá ser BRL.

O balancete e a DRE deverão utilizar valores convertidos para a moeda funcional.

A conciliação individual deverá permitir visualizar tanto o valor original quanto o convertido.

Não some valores de moedas diferentes diretamente.

Permita lançamentos manuais de variação cambial e ajustes de avaliação.

---

20. Dashboard

Desenvolva uma página inicial com indicadores financeiros e contábeis.

Indicadores

- Saldo total das contas bancárias;
- Disponibilidades financeiras;
- Patrimônio líquido contábil;
- Total do ativo;
- Total das obrigações;
- Receitas do período;
- Custos e despesas do período;
- Resultado líquido;
- Movimentações pendentes de classificação;
- Movimentações pendentes de contabilização;
- Contas com divergências de conciliação.

Gráficos

- Evolução mensal do patrimônio líquido;
- Evolução mensal do resultado;
- Receitas versus despesas;
- Despesas por categoria;
- Composição dos ativos;
- Distribuição dos recursos por instituição financeira;
- Evolução do saldo bancário.

Diferencie claramente os indicadores baseados em fluxo financeiro daqueles baseados na contabilidade.

Transferências internas não deverão ser consideradas receitas ou despesas nos indicadores de resultado.

Todos os gráficos deverão permitir filtragem por período e, quando aplicável, por conta ou categoria.

---

21. Banco de dados

Crie um banco de dados relacional normalizado, contendo, no mínimo, as seguintes tabelas:

Tabela| Finalidade
entities| Entidades contábeis
entity_members| Usuários vinculados às entidades
chart_of_accounts| Plano de contas
bank_accounts| Contas bancárias
import_batches| Lotes de importação
imported_files| Arquivos importados
bank_transactions| Movimentações originais dos extratos
transaction_sources| Origens dos registros importados
financial_transactions| Classificações financeiras
financial_splits| Rateios financeiros
contacts| Fornecedores e clientes
financial_categories| Categorias financeiras
classification_rules| Regras de classificação
journal_entries| Cabeçalhos dos lançamentos contábeis
journal_entry_lines| Partidas contábeis
financial_journal_links| Vinculação financeira e contábil
transfer_matches| Correspondência entre transferências
reconciliations| Conciliações de saldos
reconciliation_items| Itens conciliados
accounting_periods| Períodos contábeis
attachments| Documentos comprobatórios
exchange_rates| Taxas de conversão
audit_logs| Histórico de alterações
user_settings| Preferências do usuário

Utilize chaves estrangeiras e restrições de integridade referencial.

O plano de contas deverá possuir autorrelacionamento para representar a conta superior.

A tabela de lançamentos contábeis deverá conter um cabeçalho relacionado a múltiplas partidas.

Cada partida deverá conter conta contábil, valor de débito, valor de crédito e demais informações complementares.

Implemente operações contábeis em transações atômicas no banco de dados, garantindo que todas as partidas sejam gravadas juntas ou que nenhuma seja gravada.

Implemente mecanismos de idempotência para impedir contabilizações duplicadas em reprocessamentos.

Não utilize tabelas de saldos editáveis manualmente como fonte principal do balancete ou da DRE. Os lançamentos contábeis confirmados deverão ser a fonte oficial dessas informações.

---

22. Encerramento de períodos

Permita definir períodos contábeis como:

- Aberto;
- Em revisão;
- Encerrado.

Períodos encerrados deverão bloquear alterações, exclusões e inclusões de lançamentos.

A reabertura deverá exigir permissão apropriada e justificativa, ficando registrada no histórico de auditoria.

Prepare a estrutura para futuros procedimentos de apuração e encerramento de resultado.

Utilize, quando aplicável, a conta auxiliar:

6.02.01.01.0002 — Apuração do Resultado do Exercício.

---

23. Design e experiência do usuário

O sistema deverá possuir aparência profissional, semelhante a sistemas modernos de ERP, contabilidade e gestão financeira.

Utilize como referência visual a organização do balancete anexado, mas adapte-a para uma interface web moderna.

Identidade visual

- Fundo predominantemente branco ou cinza muito claro;
- Roxo ou violeta como cor principal;
- Menu lateral em tons neutros;
- Verde discreto para entradas e resultados positivos;
- Vermelho discreto para saídas e resultados negativos;
- Tipografia Inter ou similar;
- Bordas suaves;
- Ícones minimalistas;
- Modo claro e escuro.

Priorize uma interface compacta, com alta densidade de informações, adequada a usuários da área contábil que trabalham diariamente com grandes volumes de movimentações.

Evite cartões excessivamente grandes, espaços vazios desnecessários e elementos decorativos que reduzam a produtividade.

Tabelas

Todas as tabelas principais deverão possuir:

- Cabeçalho fixo;
- Ordenação por coluna;
- Redimensionamento de colunas;
- Seleção de registros;
- Filtros;
- Pesquisa;
- Paginação ou virtualização;
- Alinhamento de valores monetários à direita;
- Possibilidade de ocultar colunas;
- Exportação;
- Destaque visual para contas sintéticas.

Atalhos de teclado

Implemente atalhos para:

- Enter: confirmar edição;
- Tab: avançar para o próximo campo;
- Shift + Tab: retornar ao campo anterior;
- Esc: cancelar edição;
- Ctrl + S: salvar;
- Ctrl + F: pesquisar dentro da tabela, quando possível.

Priorize o uso no computador, mantendo responsividade para tablets e celulares.

---

24. Segurança e auditoria

Como o sistema armazenará informações financeiras, implemente:

- Autenticação segura;
- Isolamento dos dados por usuário e entidade;
- Row Level Security;
- Armazenamento privado de extratos e documentos;
- URLs temporárias para acesso aos arquivos;
- Validação de arquivos no backend;
- Controle de permissões;
- Histórico de alterações;
- Registro de exclusões e estornos;
- Exportação dos dados para backup.

Registre, para as operações relevantes:

- Usuário responsável;
- Data e hora;
- Tipo da alteração;
- Valor anterior;
- Valor posterior;
- Justificativa, quando necessária.

Não exponha credenciais, chaves administrativas ou informações financeiras no código-fonte do frontend.

Não utilize os arquivos reais anexados como dados demonstrativos públicos.

---

25. Ordem de implementação

Desenvolva o sistema progressivamente, seguindo esta ordem:

Fase 1 — Estrutura fundamental

- Banco de dados;
- Autenticação;
- Interface principal;
- Plano de contas;
- Cadastro de contas bancárias;
- Fornecedores e clientes;
- Categorias financeiras.

Fase 2 — Importação bancária

- Importação de CSV;
- Importação de XLS e XLSX;
- Importação de OFX;
- Importação de PDF;
- Normalização;
- Identificação de duplicidades;
- Validação de saldos;
- Visualização de extratos.

Fase 3 — Integração financeira e contábil

- Classificação financeira;
- Regras automáticas;
- Rateios;
- Transferências entre contas;
- Motor de partidas dobradas;
- Lançamentos contábeis automáticos;
- Lançamentos contábeis manuais.

Fase 4 — Relatórios contábeis

- Conciliação de saldos;
- Balancete;
- DRE;
- Saldos de abertura;
- Exportação de relatórios.

Fase 5 — Recursos complementares

- Dashboard;
- Múltiplas moedas;
- Encerramento de períodos;
- Auditoria;
- Otimização de desempenho;
- Testes de integridade.

Não avance para funcionalidades meramente visuais antes de garantir a integridade dos dados e o funcionamento do motor contábil.

---

26. Testes obrigatórios de aceitação

Antes de considerar o sistema funcional, valide os seguintes cenários:

1. Importar um extrato CSV do Banco Inter.
2. Importar um extrato XLSX do Mercado Pago.
3. Importar os respectivos extratos em PDF.
4. Reimportar o mesmo arquivo sem duplicar movimentações.
5. Importar o mesmo extrato em outro formato sem duplicar registros equivalentes.
6. Preservar movimentações legítimas com valores e descrições semelhantes.
7. Classificar um recebimento como receita e gerar corretamente débito e crédito.
8. Classificar um pagamento como despesa.
9. Classificar um pagamento de cartão como baixa de obrigação, sem duplicar despesas anteriormente contabilizadas.
10. Realizar uma transferência entre contas próprias sem afetar o resultado.
11. Realizar um rateio entre múltiplas contas contábeis.
12. Registrar um lançamento contábil manual sem movimentação bancária.
13. Registrar uma receita ou despesa por competência e liquidá-la posteriormente pelo financeiro, sem reconhecimento duplicado.
14. Impedir a confirmação de lançamentos desequilibrados.
15. Alterar uma classificação financeira e atualizar o lançamento contábil existente.
16. Alterar um lançamento manual e verificar a atualização do balancete.
17. Conferir o saldo anterior e o saldo atual de uma conta.
18. Validar a consolidação das contas sintéticas.
19. Validar que a DRE considera exclusivamente as contas do grupo 3.
20. Validar que a DRE utiliza apenas os movimentos do período selecionado.
21. Importar saldos de abertura sem duplicar contas sintéticas.
22. Realizar uma conciliação bancária e identificar eventuais diferenças.
23. Bloquear alterações em períodos encerrados.
24. Confirmar que um usuário não consegue acessar dados de outra entidade sem autorização.

Utilize dados fictícios para testes automatizados.

Utilize os arquivos anexados em ambiente privado para validar os respectivos layouts de importação.

---

27. Diretriz final

A prioridade absoluta do projeto deverá ser a integridade contábil.

O sistema não deverá funcionar apenas como um gerenciador de receitas e despesas, mas como uma solução integrada de escrituração contábil e gestão financeira.

O fluxo fundamental será:

Extrato bancário → Movimentação financeira → Classificação → Lançamento contábil → Conciliação → Balancete → DRE.

Todas as etapas deverão estar interligadas e possuir rastreabilidade.

O usuário deverá conseguir partir de um saldo apresentado no balancete ou na DRE, consultar os lançamentos que o compõem, acessar a classificação financeira e chegar até a movimentação original do extrato bancário, quando existente.

O caminho inverso também deverá ser possível.

Implemente o projeto com funcionalidades reais e persistentes. Não utilize botões sem ação, relatórios com valores estáticos ou telas que apenas simulem operações.

Quando alguma funcionalidade não estiver concluída, identifique-a explicitamente como pendente de implementação.

Comece pela estrutura do banco de dados, pelo plano de contas e pela arquitetura central de escrituração contábil, seguindo posteriormente as fases definidas.

This project was built with [Lovable](https://lovable.dev).

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/0dbe3fc7-104b-4e75-8aaf-f4bc19384631).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
