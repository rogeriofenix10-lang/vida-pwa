import { describe, expect, it } from "vitest";
import { isExplicitGmailReadRequest } from "./irisServiceIntent";

describe("intenção de leitura do Gmail", () => {
  it.each([
    ["Consulte meus e-mails de hoje", true],
    ["Me mostre as mensagens recentes do Gmail", true],
    ["Leia uma mensagem do Gmail", true],
    ["Quantos e-mails recebi?", true],
    ["Leia o e-mail número 2", true],
    ["Quais mensagens chegaram hoje?", true],
    ["Qual é o e-mail do cliente?", false],
    ["Escreva uma mensagem para o cliente", false],
    ["Envie um e-mail para o cliente", false],
    ["Responda ao e-mail do fornecedor", false],
    ["Olá, Íris", false],
    ["   ", false],
  ])("%s -> %s", (text, expected) => {
    expect(isExplicitGmailReadRequest(text)).toBe(expected);
  });
});
