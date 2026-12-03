# Agendamento Full

O cliente abre **Agendamento Full** em `/full`. A equipe usa `/admin/full` para configurar as regras, conferir solicitações e conduzir cada etapa. O sino do cabeçalho abre as notificações do módulo.

## Ativação

1. Na área administrativa, abra **Regras de agendamento**. Informe a capacidade diária em número de agendamentos, se a antecedência usa dias úteis ou corridos e as faixas de quantidade em ordem crescente. A última faixa define o maior total de unidades aceito.
2. Para enviar e-mails, configure `FULL_EMAIL_FROM` com um remetente verificado no Resend e `RESEND_API_KEY` no ambiente do backend. O serviço retenta entregas pendentes e as notificações internas funcionam independentemente do provedor.

## Regras implementadas

- Dias úteis são de segunda a sexta. A agenda usa o horário de São Paulo.
- O saldo é retirado do estoque disponível na confirmação e fica vinculado à solicitação. Kits consomem seus componentes. Cancelar devolve o saldo. Despachar encerra a reserva e mantém a baixa registrada.
- O cliente pode alterar a data ou cancelar enquanto o agendamento estiver em **Agendado**. A operação pode cancelar uma solicitação aberta com motivo e pode reagendar em **Agendado** ou **Aguardando código de despacho**.
- Cada arquivo pode ter até 2 MB. As fotos aceitas são JPEG e PNG. Os documentos são PDFs. Envie as etiquetas de volumes em um PDF com uma página por volume.
- O código de despacho pode ser informado pelo cliente na data agendada. Os registros de alterações e anexos ficam no histórico.
