# Guia visual de importação na Íris

## O erro mostrado na sua tela

Na primeira imagem, o arquivo foi colocado em **Anexar original local (opcional)**. Esse campo apenas anexa um documento a um cadastro manual. Ele não importa clientes e não cria contas a pagar.

![Campo de anexo do cadastro manual](tela-cadastro-manual.png)

## Fluxo correto

![Fluxo de importação da Íris](fluxo-importacao-iris.png)

## 1. Importar uma lista de clientes

1. Abra [Administração Comercial](https://gentle-bread-2f69.pages.dev/comercial/).
2. Role a tela até **Importação local**.
3. Clique em **Importar arquivo de clientes**.
4. Escolha o arquivo na pasta Downloads. O formato recomendado é `.xlsx`.
5. Aguarde a prévia aparecer.
6. Confira nome, empresa, CNPJ, telefone, e-mail e os demais campos.
7. Clique em **Salvar clientes**.
8. Desça até **Carteira**. O título deverá mostrar **Clientes (quantidade)**.

![Botão correto para importar clientes e área Carteira](tela-importacao-clientes.png)

Se o arquivo aparecer em **Anexar original local**, cancele essa seleção e use o botão **Importar arquivo de clientes**, que fica mais abaixo na mesma página.

## 2. Importar contas a pagar, faturas ou extratos

1. Abra o módulo **Finanças**.
2. Escolha **Importar fatura ou extrato**.
3. Selecione o PDF, XLSX ou CSV.
4. Confira a prévia dos lançamentos.
5. Verifique a descrição, data, valor e categoria de cada item.
6. Confirme somente os lançamentos corretos.
7. Consulte os resultados nas áreas **Contas a pagar**, **Despesas** e **Relatórios**.

A Íris não deve criar lançamentos quando o arquivo não tiver texto legível ou dados suficientes.

## 3. Cadastrar cliente e outros registros comerciais

1. Em **Administração Comercial**, use **Novo registro manual**.
2. Em **Tipo de registro**, escolha **Cliente** para o cadastro principal. Use Fornecedor, Pedido, Comissão, Meta ou Inadimplência somente para os respectivos registros operacionais.
3. Preencha **Nome ou referência**.
4. Informe empresa, valor, status e observações.
5. Use **Anexar original local** apenas se quiser guardar o documento junto desse cadastro.
6. Clique em **Salvar registro**.
7. Consulte o resultado em **Gestão Operacional**.

Para preencher clientes a partir de uma planilha, use o fluxo da seção 1: a Íris reconhece as colunas, mostra uma prévia editável, marca duplicidades por CNPJ/CPF, e-mail ou nome/endereço/cidade e só salva depois da sua confirmação. O anexo manual não substitui a importação e não cria um cliente automaticamente.

## 4. Sincronizar depois de salvar

A importação local não envia dados automaticamente. Depois de salvar os registros:

1. Ative o modo conectado e desbloqueie os serviços em Configurações.
2. Volte à Administração Comercial.
3. Clique em **Sincronizar agora**.
4. Confirme o envio quando a Íris mostrar a janela de confirmação.

![Área de sincronização](tela-sincronizacao.png)

No modo local, o botão informa que a sincronização está bloqueada. Os dados continuam disponíveis neste dispositivo.
