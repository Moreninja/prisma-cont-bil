# Faturas de cartão

## Preparar o cartão

Em **Cartões de Crédito**, selecione ou cadastre o cartão com os dias usuais de fechamento e vencimento. Vincule a conta analítica de passivo que já representa aquele cartão. Use uma conta por cartão. A vinculação não cria saldo nem altera lançamentos antigos.

Registre as compras semanais em **Lançamentos**, com débito em despesa ou ativo e crédito no cartão. Em compras parceladas, registre o valor integral na data da compra. As previsões manuais e CSV anteriores continuam disponíveis para consulta. Com a primeira fatura confirmada, o fluxo passa a usar apenas as faturas e os cronogramas importados daquele cartão. Confira se há previsões antigas que ainda precisam ser representadas nas faturas.

## Conferir uma fatura

1. Importe as faturas em ordem de vencimento, começando pelo histórico mais antigo que deseja controlar. Selecione o PDF sem senha ou cole o texto. O navegador processa o arquivo localmente. O PDF original não é armazenado no Firestore.
2. Confira banco, datas, mínimo, total e saldo anterior. Os padrões são Inter, Mercado Pago, Rico e Nubank. Quando o fechamento não estiver disponível, como pode ocorrer no Inter, informe a data real do ciclo. A confirmação exige diferença zero entre saldo anterior mais itens com sinal e total impresso.
3. Use o filtro de pendências e clique em uma linha para ajustar. Confira as sugestões do razão, as regras gerais de classificação e as categorias previamente usadas. Um vínculo preserva a partida anterior. A busca usa a conta individual do cartão, o valor integral e a data. Se houver mais de uma possibilidade, escolha o lançamento correto. Uma partida não pode ser reutilizada. Confira também os movimentos no passivo sem vínculo.
4. Para uma compra nova, informe a categoria ou a conta analítica. Para parcelamento, confirme o total no comprovante. O valor sugerido pode diferir por centavos. As parcelas futuras distribuem exatamente o saldo após a parcela atual. Diferenças confirmadas são redistribuídas entre as próximas parcelas. A última precisa quitar o saldo.
5. Para uma parcela intermediária, vincule a um cronograma, a um lançamento original ou ao saldo de abertura já existente. Informe apenas o valor ainda devido, incluindo a parcela atual. O sistema limita os vínculos à abertura disponível. Não crie novo lançamento de despesa para uma compra histórica já reconhecida.
6. Confira o impacto mensal e os novos lançamentos antes de confirmar. O saldo do cartão no razão considera todas as compras reconhecidas. A diferença entre o razão e a previsão também pode incluir compras de ciclos seguintes ou baixas ainda sem vínculo.

A conciliação aceita uma linha do passivo contra uma ou várias contrapartidas de despesa ou ativo. Rateios exigem confirmação. Se um lançamento agrupar diversas compras em várias linhas do mesmo passivo, confira o razão antes de continuar. Não crie uma despesa duplicada para resolver a pendência.

## Pagamentos e créditos

Em **Faturas importadas**, abra a fatura mais recente. Selecione a baixa já contabilizada em débito do cartão e crédito do banco. Se a baixa ainda não existir, classifique o movimento bancário pela conta do passivo em **Conciliação bancária**. É possível selecionar uma saída no extrato com o mesmo banco, a mesma data e o mesmo valor. A conciliação selecionada e o vínculo do pagamento são gravados juntos. Desvincular da fatura preserva a partida e a conciliação.

Vincule pagamentos parciais, antecipados e automáticos antes de importar o próximo ciclo. O saldo em aberto permanece na previsão e um excedente abate os próximos vencimentos. O pagamento impresso na próxima fatura é informativo. A conferência compara o saldo transportado com os pagamentos vinculados até o fechamento.

Use valores negativos para devoluções e cashback e selecione a contrapartida do crédito na data indicada. Lance juros, multas, IOF e tarifas em conta de resultado no fechamento. Se a própria fatura for parcelada, separe os encargos do principal reconhecido. Quando o principal também fizer parte do saldo anterior, classifique a transferência negativa e as parcelas como **Parcelamento da fatura (principal)**. Só os encargos geram nova despesa.

Uma compra de R$ 1.200,00 em 12 vezes gera uma única despesa de R$ 1.200,00 na competência da compra e doze previsões de R$ 100,00. A fatura confirmada substitui a previsão do mês. Após o primeiro pagamento, restam R$ 1.100,00 no passivo se não houver outros movimentos.

## Criar um layout sem alterar o código

Se o banco não for reconhecido, o editor será aberto automaticamente. Se o resultado de um layout existente divergir, use **Criar layout a partir deste**.

- Defina um nome e um texto fixo que identifique o banco de forma inequívoca. Evite nome de titular, número do cartão, datas e valores variáveis.
- Use os rótulos e deslocamentos para localizar os campos. O deslocamento zero usa a própria linha, 1 a linha seguinte e −1 a anterior. A posição 1 seleciona a primeira ocorrência e −1 a última.
- Ajuste as páginas, os delimitadores da tabela e as colunas em percentual da largura da página. A linha deve começar pela data. Especifique qual valor monetário usar e se os sinais estão invertidos. Separe termos de crédito e exclusão com a barra vertical.
- Teste na prévia e selecione **Salvar como novo layout**. Isso grava o modelo para a entidade sem importar os itens. Os modelos personalizados têm prioridade sobre os padrões. Você pode trocar o modelo manualmente. A troca recalcula a prévia e substitui ajustes manuais.

O leitor atende a linhas com data inicial, descrição e valor brasileiro com vírgula decimal. Aceita parcelas como 1/3 e 1 de 3. Para digitalizações sem texto ou formatos incompatíveis, use texto transcrito ou a fatura manual. Não há OCR automático.

## Operação e implantação

Os controles de fatura guardam os itens, compras e parcelas no mesmo documento. Os pagamentos, vínculos de partidas, layouts e estado do cartão usam controles próprios. Limites por fatura de 850.000 bytes de conteúdo e 400 vínculos com compras no razão. Os lançamentos, os resumos mensais e o progresso são atualizados em blocos de até três partidas por transação. Uma interrupção pode deixar blocos já contabilizados. Retome o lote em **Cartões de Crédito** ou exclua o lote incompleto antes de prosseguir.

A exclusão definitiva começa pela última fatura. Desvincule primeiro seus pagamentos e eventuais conciliações dos lançamentos que ela gerou. A exclusão apaga as partidas criadas pela importação, preserva as partidas semanais e libera os vínculos. Não há reversão. Períodos encerrados impedem alterações retroativas.

Antes de usar em produção, revise e publique as regras de `firestore.rules` junto com a versão do aplicativo. Não há migração automática de dados. Para validar, execute `npm test`, `npx tsc --noEmit`, `npm run lint` e `npm run build`. Os testes de integração requerem o emulador do Firestore em 127.0.0.1 na porta 8778 com o projeto fictício `demo-prisma` e as regras do repositório. Ative-os com `PRISMA_EMULATOR=1 npm test`.
