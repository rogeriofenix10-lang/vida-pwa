function normalizeText(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Gmail na PWA é somente leitura: só consulta a caixa após um pedido explícito de busca/leitura. */
export function isExplicitGmailReadRequest(value: string) {
  const text = normalizeText(value.trim());
  if (!text) return false;

  const mentionsMailbox = /\b(?:gmail|e[-\s]?mails?|emails?|mensag(?:em|ens)|caixa de entrada)\b/.test(text);
  const asksToRead = /\b(?:consult(?:e|ar|a|ou|ei|ando)?|busc(?:e|ar|a|ou|ei|ando)?|pesquis(?:e|ar|a|ou|ei|ando)?|list(?:e|ar|a|ou|ando)?|mostr(?:e|ar|a|ou|ando)?|ver|veja|leia|ler|leitura|cont(?:e|ar|ou)|quant(?:o|os|as)|receb(?:i|emos|eu|er)|cheg(?:ou|aram|ar)|ultim(?:o|a|os|as)|recent(?:e|es))\b/.test(text);
  const asksToWrite = /\b(?:envie|enviar|manda|mande|mandar|responda|responder|escreva|escrever|redija|encaminhe|exclua|apague|arquive|arquivar)\b/.test(text);

  return mentionsMailbox && asksToRead && !asksToWrite;
}
