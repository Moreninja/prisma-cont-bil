# Prisma Contábil • roteiro de homologação

## Preparação

A aplicação depende da versão correspondente de `firestore.rules`. Uma sincronização do código pelo AI Studio não garante a publicação dessas regras. Use primeiro uma instância de teste e confirme o projeto e o banco nomeado de destino no Firebase. Evite usar duas versões do cliente para gravar na mesma entidade.

O projeto usa Node 24 e npm. O arquivo de rotas é produzido pelo TanStack durante o build. Na raiz, execute `npm ci`, `npm run build`, `npx tsc --noEmit` e `npm test`. Para incluir os cenários de integração, inicie o emulador local com as regras da branch e sem dados reais. Exemplo com Java 21 e o emulador do Firestore 1.20.2 já instalado.

```sh
java -jar cloud-firestore-emulator-v1.20.2.jar --host 127.0.0.1 --port 8778 --project_id demo-prisma --rules firestore.rules
```

Em outro terminal, execute `PRISMA_EMULATOR=1 npm test`. No PowerShell, defina `$env:PRISMA_EMULATOR="1"` antes de executar `npm test`. Os testes usam o projeto demonstrativo e usuários simulados. As recusas de gravação esperadas aparecem no log do emulador.

## Conferência de ponta a ponta

1. Crie uma entidade de teste. Cadastre contas analíticas de banco, obrigação, despesa e patrimônio líquido. Vincule o banco e a categoria de energia. Em Parâmetros, selecione competência e configure a obrigação. Configure as contas de direitos e transferências em trânsito se aplicáveis.
2. Registre uma abertura em 01/10 com débito de R$ 2.000 no banco e crédito de R$ 2.000 no PL. Registre no cadastro bancário o saldo inicial de R$ 2.000 para o extrato. Esse valor cadastral serve à conferência bancária e não gera partida.
3. Importe uma saída de R$ 1.000 em 10/11. Sincronize em Movimentações. Classifique como energia, informe competência de 31/10 e contabilize. Em outubro, confira banco de R$ 2.000, obrigação de R$ 1.000 e resultado negativo de R$ 1.000. Em novembro, a obrigação deve zerar e o banco ficar em R$ 1.000. A DRE de novembro não deve repetir a despesa.
4. Em Conciliação bancária, selecione extrato e razão. Confira a diferença zero e confirme o grupo. Verifique que a exclusão é bloqueada. Desconcilie e estorne em 15/11. As duas partes são estornadas juntas. Outubro mantém os valores e novembro recebe o efeito inverso. Verifique o razão acumulado antes de reclassificar.
5. Crie um título de R$ 100 em três parcelas. Confira R$ 33,34, R$ 33,33 e R$ 33,33. Vincule a baixa a um movimento financeiro existente e confira a projeção. Faça o mesmo com uma fatura e um pagamento parcial.
6. Compare o saldo final com o extrato do banco. Resolva rascunhos, pendências e divergências antes de encerrar o mês. Confirme que lançamentos retroativos são recusados. Reabra somente com justificativa.
7. Exporte uma cópia sem operações concorrentes. Restaure em outra entidade e compare contagens, balancete e DRE. Preserve o arquivo em armazenamento protegido. A restauração não concede acessos, recria os horários de gravação e mantém as datas contábeis. Uma tentativa interrompida fica marcada como incompleta.
8. Para consulta externa, confira o UID com o leitor. O acesso permite ler plano, cabeçalhos e partidas, inclusive rascunhos. O leitor abre o balancete com o código da entidade em Parâmetros e acesso. Revogue o acesso após o uso. A revogação impede novas leituras e não remove cópias já exportadas.

## Alcance e limites

- As consultas percorrem páginas de 500 registros. Várias telas fazem a consolidação completa no navegador para trazer o saldo anterior. Monitore leituras, latência e memória em entidades grandes. Paginar a tabela não limita o custo da consulta.
- A compatibilidade com os campos monetários anteriores é preservada. Novos movimentos, rateios e partidas também registram centavos inteiros. Não há regravação em massa do histórico. A consolidação de moedas distintas permanece bloqueada.
- Títulos e cartões são controles financeiros. Vincular uma baixa não contabiliza duas vezes. A apropriação contábil depende de contabilizar o movimento ou de fazer o lançamento manual cabível. O modo de caixa gerencial desloca movimentos financeiros vinculados, preservando a data de ajustes manuais e estornos.
- O bloqueio por período não gera automaticamente a apuração do resultado do exercício. A DFC usa as contas bancárias e o enquadramento informado para as contrapartidas. Confira lançamentos compostos, contas auxiliares, grupos da DRE e contas redutoras.
- O histórico combina eventos gravados pelas novas rotinas e a última versão disponível de cadastros e movimentos. As alterações anteriores à instalação não têm trilha retroativa.
- A sugestão de combinações é limitada e exige confirmação. A exclusão do extrato com vínculo exige remover o movimento financeiro separadamente, depois de desfazer conciliações e estornar, quando aplicável.
- O backup do navegador percorre coleções em sequência e não substitui uma cópia administrada do banco. O proprietário mantém a responsabilidade por revisar os dados e as permissões antes do uso real.
