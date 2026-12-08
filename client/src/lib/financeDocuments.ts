import { readDocumentText, type DocumentReadResult, type OcrProgress } from "./localOcr";
import { parseCardStatement, redactFinancialIdentifiers } from "@shared/cardStatement";
import { EXPENSE_CATEGORIES, type ExpenseCategory, type ParsedExpense } from "@shared/expenseParser";
import type { FinanceHolder } from "./financeOwnership";

export const INCOME_CATEGORIES = [
  "Salário",
  "Vendas",
  "Serviços",
  "Comissões",
  "Reembolso",
  "Rendimentos",
  "Outros",
] as const;

export type IncomeCategory = (typeof INCOME_CATEGORIES)[number];
export type FinanceCategory = ExpenseCategory | IncomeCategory;

export type FinancialEntry = {
  id: string;
  type: "expense" | "income";
  description: string;
  amount: number;
  category?: FinanceCategory;
  status: "open" | "paid" | "overdue";
  createdAt: string;
  dueAt: string;
  referenceDate?: string;
  source?: string;
  sourceDocumentId?: string;
  purchaseDate?: string;
  sourceLineKey?: string;
  institution?: string;
  brand?: string;
  holder?: FinanceHolder;
  holderSource?: "invoice" | "manual";
};

type StatementDocument = {
  id: string; name: string; createdAt: string; kind?: string;
  money: ParsedExpense[]; institution?: string; brand?: string; holder?: FinanceHolder;
};

export type FinancialStatementSnapshot = {
  money?: unknown;
  total?: number;
  institution?: string;
  brand?: string;
  statementTotal?: number;
  statementDueAt?: string;
  holder?: FinanceHolder;
  holderSource?: "statement" | "manual";
  extractedText?: string;
  analysis?: string;
  confidence?: number;
  warnings?: string[];
};

/** A blocked or empty reparse cannot change the date/metadata used to group existing ledger rows. */
export function preserveBlockedStatementData<T extends FinancialStatementSnapshot>(
  next: T,
  previous: T | undefined,
  warning: string,
): T {
  if (!previous) return { ...next, warnings: [...(next.warnings ?? []), warning] } as T;
  return {
    ...next,
    money: previous.money,
    total: previous.total,
    institution: previous.institution,
    brand: previous.brand,
    statementTotal: previous.statementTotal,
    statementDueAt: previous.statementDueAt,
    holder: previous.holder,
    holderSource: previous.holderSource,
    extractedText: previous.extractedText,
    analysis: previous.analysis,
    confidence: previous.confidence,
    warnings: [...(previous.warnings ?? []), warning],
  } as T;
}

const isReliable = (reading: DocumentReadResult) =>
  Boolean(reading.text.trim()) && (reading.method !== "ocr" || reading.confidence >= 45);

async function readFinancialSource(
  file: File,
  onProgress?: (progress: OcrProgress) => void,
  forceOcr = false,
): Promise<DocumentReadResult> {
  if (/\.xlsx$/i.test(file.name) || /spreadsheetml|excel/.test(file.type)) {
    onProgress?.({ status: "Lendo todas as planilhas XLSX localmente", progress: 0.2 });
    const excelModule = await import("read-excel-file/browser");
    const sheets = await excelModule.default(file);
    const text = sheets
      .flatMap((sheet) => (sheet.data as readonly (readonly unknown[])[]).map((row) =>
        row.map((value) => value instanceof Date && Number.isFinite(value.getTime())
          ? value.toISOString().slice(0, 10)
          : String(value ?? "").trim()).join("\t"),
      ))
      .filter((row) => row.trim())
      .join("\n")
      .slice(0, 300000);
    onProgress?.({ status: "Planilha XLSX lida; preparando prévia dos lançamentos", progress: 1 });
    return {
      text,
      method: text ? "text-layer" : "empty",
      confidence: text ? 100 : 0,
      pages: sheets.length,
      warning: text ? undefined : "A planilha foi aberta, mas não contém texto reconhecível.",
    };
  }
  return readDocumentText(file, onProgress, { forceOcr });
}

/** Local text first; retry the actual PDF images if no transaction could be read. */
export async function readFinancialDocument(
  file: File,
  onProgress?: (progress: OcrProgress) => void,
  forceOcr = false,
) {
  let reading = await readFinancialSource(file, onProgress, forceOcr);
  let statement = parseCardStatement(reading.text);
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (isPdf && !forceOcr && (!statement.expenses.length || !isReliable(reading))) {
    onProgress?.({ status: "Conferindo a imagem das páginas para encontrar transações", progress: 0 });
    try {
      const fallback = await readFinancialSource(file, onProgress, true);
      const retried = parseCardStatement(fallback.text);
      if (isReliable(fallback) && (!isReliable(reading) || retried.expenses.length > statement.expenses.length)) {
        reading = fallback;
        statement = retried;
      } else if (fallback.warning) {
        reading = { ...reading, warning: [reading.warning, fallback.warning].filter(Boolean).join(" ") };
      }
    } catch {
      reading = { ...reading, warning: [reading.warning, "A segunda leitura por imagem não concluiu; confira o documento ou tente OCR novamente."].filter(Boolean).join(" ") };
    }
  }
  return { reading, statement, reliable: isReliable(reading) };
}

/** Digest contains no filename, account or card identifier. */
export async function financialFileHash(file: Blob) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

const lineKey = (date: string | undefined, source: string, amount: number) =>
  JSON.stringify([date ?? "", redactFinancialIdentifiers(source).replace(/\s+/g, " ").trim(), amount.toFixed(2)]);

/** Reparse replaces only this document's rows when every prior row is safely matched. */
export function buildStatementEntries<T extends FinancialEntry>(document: StatementDocument, current: T[]): T[] {
  const prefix = `${document.id}:expense:`;
  const previous = current.filter((entry) => entry.sourceDocumentId === document.id || entry.id.startsWith(prefix));
  const retained = current.filter((entry) => entry.sourceDocumentId !== document.id && !entry.id.startsWith(prefix));
  const unmatched = [...previous];
  const usedIds = new Set(current.map((entry) => entry.id));
  const lines = document.kind === "financeiro" ? document.money : [];
  const generated = lines.map((line): T => {
    const signature = lineKey(line.date, line.source, line.amount);
    let matchIndex = unmatched.findIndex((entry) => entry.sourceLineKey === signature);
    if (matchIndex < 0) matchIndex = unmatched.findIndex((entry) => lineKey(entry.purchaseDate, entry.description, entry.amount) === signature);
    // Legacy entries did not store a purchase date.
    if (matchIndex < 0) matchIndex = unmatched.findIndex((entry) => !entry.purchaseDate &&
      redactFinancialIdentifiers(entry.description) === redactFinancialIdentifiers(line.source) && entry.amount === line.amount);
    const old = matchIndex >= 0 ? unmatched.splice(matchIndex, 1)[0] : undefined;
    const manualHolderOverride = old?.holderSource === "manual" || (old?.holder !== undefined && old?.holderSource === undefined);
    let id = old?.id;
    if (!id) {
      let index = 0;
      while (usedIds.has(`${prefix}${index}`)) index++;
      id = `${prefix}${index}`;
      usedIds.add(id);
    }
    return {
      ...old,
      id, type: old?.type ?? "expense", description: old?.description ?? redactFinancialIdentifiers(line.source),
      amount: old?.amount ?? line.amount, category: old?.category ?? line.category,
      status: old?.status ?? "open", createdAt: old?.createdAt ?? document.createdAt,
      dueAt: old?.dueAt ?? "", source: redactFinancialIdentifiers(document.name),
      sourceDocumentId: document.id, purchaseDate: old?.purchaseDate ?? line.date,
      sourceLineKey: signature,
      institution: old?.institution ?? document.institution, brand: old?.brand ?? document.brand,
      holder: manualHolderOverride ? old?.holder : document.holder,
      holderSource: manualHolderOverride ? "manual" : "invoice",
    } as T;
  });
  // If any old row cannot be reconciled, leave the ledger untouched for manual review.
  if (unmatched.length > 0) return current;
  return [...generated, ...retained];
}

export function groupExpenses(entries: FinancialEntry[]) {
  const map = new Map<ExpenseCategory, { category: ExpenseCategory; totalCents: number; count: number; entries: FinancialEntry[] }>();
  for (const entry of entries.filter((item) => item.type === "expense")) {
    if (!Number.isFinite(entry.amount) || entry.amount < 0) continue;
    const cents = Math.round((entry.amount + Number.EPSILON) * 100);
    if (!Number.isSafeInteger(cents)) continue;
    const category = entry.category && EXPENSE_CATEGORIES.includes(entry.category as ExpenseCategory)
      ? entry.category as ExpenseCategory
      : "Outros";
    const group = map.get(category) ?? { category, totalCents: 0, count: 0, entries: [] };
    group.totalCents += cents;
    group.count++;
    group.entries.push(entry);
    map.set(category, group);
  }
  return [...map.values()]
    .map(({ totalCents, ...group }) => ({ ...group, total: totalCents / 100 }))
    .sort((a, b) => b.total - a.total);
}
