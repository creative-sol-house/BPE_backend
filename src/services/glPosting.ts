// services/glPosting.ts
// ═══════════════════════════════════════════════════════════════════════════
// GENERAL LEDGER POSTING
// One place that turns invoices, payments and supplier bills into journal
// entries, and undoes them when the source document changes or is removed,
// so the books always follow what the rest of the app shows.
// ═══════════════════════════════════════════════════════════════════════════

import { Types } from 'mongoose';
import {
  Account,
  BankAccount,
  BookEntry,
  IAccount,
  IInvoice,
  IJournalEntry,
  IPayment,
  JournalEntry,
  LedgerEntry,
  Payment,
  postJournalEntry,
  postLedgerEntry,
  reverseJournalEntry,
  round2,
} from '../model/accounting';
import Provider from '../model/Provider';
import { IProviderExpense } from '../model/ProviderExpense';

type UserId = Types.ObjectId | null | undefined;

// ── Account lookups ───────────────────────────────────────────────────────

const leaf = { isDeleted: false, isGroup: { $ne: true } };

export async function getArAccount(): Promise<IAccount | null> {
  return (
    (await Account.findOne({ ...leaf, isReceivable: true, isControlAccount: true })) ||
    (await Account.findOne({ ...leaf, isReceivable: true }).sort({ accountId: 1 })) ||
    (await Account.findOne({ ...leaf, subType: 'accounts_receivable' }).sort({ accountId: 1 }))
  );
}

export async function getApAccount(): Promise<IAccount | null> {
  return (
    (await Account.findOne({ ...leaf, isPayable: true, isControlAccount: true })) ||
    (await Account.findOne({ ...leaf, isPayable: true }).sort({ accountId: 1 })) ||
    (await Account.findOne({ ...leaf, subType: 'accounts_payable' }).sort({ accountId: 1 }))
  );
}

export async function getCashAccount(): Promise<IAccount | null> {
  return (
    (await Account.findOne({ ...leaf, isCashAccount: true }).sort({ accountId: 1 })) ||
    (await Account.findOne({ ...leaf, subType: 'cash' }).sort({ accountId: 1 }))
  );
}

/** Cash for cash payments, otherwise the first bank GL account (falls back to cash). */
export async function getMoneyAccountForMethod(method?: string | null): Promise<IAccount | null> {
  if (method && method !== 'cash') {
    const bank =
      (await Account.findOne({ ...leaf, isBankAccount: true }).sort({ accountId: 1 })) ||
      (await Account.findOne({ ...leaf, subType: 'bank' }).sort({ accountId: 1 }));
    if (bank) return bank;
  }
  return getCashAccount();
}

/** GL account linked to a BankAccount record, if any. */
export async function getBankGlAccount(bankAccountId: unknown): Promise<IAccount | null> {
  if (!bankAccountId) return null;
  const bank = await BankAccount.findById(bankAccountId).select('glAccountId').lean();
  const glId = (bank as any)?.glAccountId;
  return glId ? Account.findById(glId) : null;
}

export async function getRevenueAccount(): Promise<IAccount | null> {
  return (
    (await Account.findOne({ ...leaf, accountId: '4010', type: 'revenue' })) ||
    (await Account.findOne({ ...leaf, type: 'revenue', subType: 'operating_revenue' }).sort({ accountId: 1 })) ||
    (await Account.findOne({ ...leaf, type: 'revenue' }).sort({ accountId: 1 }))
  );
}

/** Expense account named like the bill's category, else the first operating expense account. */
export async function getExpenseAccount(category?: string | null): Promise<IAccount | null> {
  const cat = String(category || '').trim();
  if (cat) {
    const escaped = cat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const byName = await Account.findOne({
      ...leaf,
      type: 'expense',
      name: { $regex: `^${escaped}$`, $options: 'i' },
    });
    if (byName) return byName;
  }
  return (
    (await Account.findOne({ ...leaf, type: 'expense', subType: 'operating_expense' }).sort({ accountId: 1 })) ||
    (await Account.findOne({ ...leaf, type: 'expense' }).sort({ accountId: 1 }))
  );
}

// ── Reversal helpers ──────────────────────────────────────────────────────

/** Live (posted, not themselves reversals) entries for a source document. */
export async function findLiveEntries(
  referenceType: string,
  referenceId: Types.ObjectId | string,
  extra: Record<string, any> = {}
): Promise<IJournalEntry[]> {
  const filter: any = {
    referenceType,
    referenceId,
    status: 'posted',
    isDeleted: false,
    reversalOf: null,
    ...extra,
  };
  return (await JournalEntry.find(filter).sort({ createdAt: 1 })) as unknown as IJournalEntry[];
}

/**
 * Reverse a posted entry and mirror the reversal in the party sub-ledger
 * (client/provider statements), so balances there move back too.
 */
export async function reverseEntryWithLedger(
  entry: IJournalEntry,
  reason: string,
  userId: UserId
): Promise<IJournalEntry> {
  const reversal = await reverseJournalEntry(entry._id, reason, userId ?? null);

  const ledgerRows = await LedgerEntry.find({ journalEntryId: entry._id, isDeleted: false });
  for (const row of ledgerRows) {
    await postLedgerEntry({
      accountCode: row.accountCode,
      partyType: row.partyType as any,
      clientId: row.clientId ?? null,
      providerId: row.providerId ?? null,
      employeeId: row.employeeId ?? null,
      journalEntryId: reversal._id,
      entryDate: reversal.entryDate,
      description: `Reversal: ${row.description}`,
      reference: row.reference,
      referenceType: row.referenceType,
      referenceId: row.referenceId ?? null,
      debit: row.credit,
      credit: row.debit,
      invoiceId: row.invoiceId ?? null,
      paymentId: row.paymentId ?? null,
      providerExpenseId: (row as any).providerExpenseId ?? null,
    });
  }
  return reversal;
}

export async function reverseAllFor(
  referenceType: string,
  referenceId: Types.ObjectId | string,
  reason: string,
  userId: UserId,
  extra: Record<string, any> = {}
): Promise<number> {
  const live = await findLiveEntries(referenceType, referenceId, extra);
  for (const e of live) await reverseEntryWithLedger(e, reason, userId);
  return live.length;
}

// ═══════════════════════════════════════════════════════════════════════════
// INVOICES (AR)
// ═══════════════════════════════════════════════════════════════════════════

/** Dr Accounts Receivable / Cr Revenue for the invoice total. Saves invoice.journalEntryId. */
export async function postInvoiceToGL(invoice: IInvoice, userId: UserId): Promise<IJournalEntry> {
  const ar = await getArAccount();
  const revenue = await getRevenueAccount();
  if (!ar) throw new Error('No Accounts Receivable account in the chart of accounts');
  if (!revenue) throw new Error('No revenue account in the chart of accounts');
  if (!(invoice.totalAmount > 0)) throw new Error('Invoice total must be greater than 0 to post');

  const je = await postJournalEntry({
    entryDate: invoice.issueDate,
    description: `Invoice ${invoice.invoiceNumber}`,
    source: 'invoice',
    referenceType: 'Invoice',
    referenceId: invoice._id,
    currency: invoice.currency,
    lines: [
      { accountCode: ar.accountId, debit: invoice.totalAmount, clientId: invoice.clientId, invoiceId: invoice._id },
      { accountCode: revenue.accountId, credit: invoice.totalAmount, clientId: invoice.clientId, invoiceId: invoice._id },
    ],
    createdBy: userId ?? null,
  });

  await postLedgerEntry({
    accountCode: ar.accountId,
    partyType: 'client',
    clientId: invoice.clientId,
    journalEntryId: je._id,
    entryDate: invoice.issueDate,
    description: `Invoice ${invoice.invoiceNumber}`,
    reference: invoice.invoiceNumber,
    referenceType: 'Invoice',
    referenceId: invoice._id,
    debit: invoice.totalAmount,
    dueDate: invoice.dueDate,
    invoiceId: invoice._id,
  });

  invoice.journalEntryId = je._id;
  return je;
}

/** After an edit: if the posted amount or date no longer matches, reverse and post again. */
export async function syncInvoiceGL(invoice: IInvoice, userId: UserId): Promise<void> {
  const live = await findLiveEntries('Invoice', invoice._id, { source: 'invoice' });
  const shouldBePosted =
    !invoice.isDeleted && invoice.status !== 'draft' && invoice.status !== 'cancelled';

  if (!shouldBePosted) {
    for (const e of live) await reverseEntryWithLedger(e, 'Invoice cancelled or removed', userId);
    if (live.length) invoice.journalEntryId = null;
    return;
  }

  const current = live[live.length - 1];
  const sameAmount = current && Math.abs(current.totalDebit - invoice.totalAmount) < 0.01;
  const sameDate =
    current && new Date(current.entryDate).getTime() === new Date(invoice.issueDate).getTime();
  if (current && sameAmount && sameDate && live.length === 1) return;

  for (const e of live) await reverseEntryWithLedger(e, 'Invoice edited', userId);
  if (invoice.totalAmount > 0) await postInvoiceToGL(invoice, userId);
}

// ═══════════════════════════════════════════════════════════════════════════
// PAYMENTS
// ═══════════════════════════════════════════════════════════════════════════

/** Undo everything a payment posted: journal entry, cash/bank book line and bank balance. */
export async function unpostPayment(payment: IPayment, userId: UserId): Promise<void> {
  await reverseAllFor('Payment', payment._id, `Payment ${payment.paymentNumber} deleted`, userId);

  await BookEntry.updateMany(
    { paymentId: payment._id, isDeleted: false } as any,
    { $set: { isDeleted: true } }
  );

  if (payment.bankAccountId) {
    const signed = payment.direction === 'inbound' ? -payment.amount : payment.amount;
    await BankAccount.updateOne(
      { _id: payment.bankAccountId },
      { $inc: { currentBalance: round2(signed), availableBalance: round2(signed) } }
    );
  }
}

/** Keep BankAccount balance in step with a payment made through it. */
export async function applyPaymentToBank(payment: IPayment): Promise<void> {
  if (!payment.bankAccountId) return;
  const signed = payment.direction === 'inbound' ? payment.amount : -payment.amount;
  await BankAccount.updateOne(
    { _id: payment.bankAccountId },
    { $inc: { currentBalance: round2(signed), availableBalance: round2(signed) } }
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// SUPPLIER BILLS (AP)
// ═══════════════════════════════════════════════════════════════════════════

const ACCRUAL = 'ACCRUAL';
const SETTLEMENT = 'SETTLEMENT';

async function payeeLabel(expense: IProviderExpense): Promise<string> {
  if (expense.provider) {
    const p = await Provider.findById(expense.provider).select('name').lean();
    if ((p as any)?.name) return (p as any).name;
  }
  return expense.payeeName || 'Supplier';
}

async function isSettledByPayment(expenseId: Types.ObjectId): Promise<boolean> {
  const n = await Payment.countDocuments({
    isDeleted: false,
    'allocations.providerExpenseId': expenseId,
  });
  return n > 0;
}

/**
 * Bring the books in line with a supplier bill:
 *   - bill recorded   → Dr Expense / Cr Accounts Payable (dated on the bill date)
 *   - bill paid       → Dr Accounts Payable / Cr Cash or Bank (dated on the paid date),
 *                       unless a Payment document already settled it
 *   - edited          → old entries reversed, new ones posted with the new figures
 *   - cancelled/removed or set back to pending → the relevant entries reversed
 *
 * Never throws: a missing account or closed period is returned as a message so
 * the bill itself still saves.
 */
export async function syncProviderExpenseGL(
  expense: IProviderExpense,
  userId: UserId
): Promise<{ ok: boolean; message?: string }> {
  try {
    const active = !expense.isDeleted && expense.status !== 'cancelled';
    const label = await payeeLabel(expense);
    const what = expense.description || expense.category || 'bill';

    // ── Accrual (Dr Expense / Cr AP) ─────────────────────────────────
    const accruals = await findLiveEntries('ProviderExpense', expense._id, {
      source: 'provider_expense',
    });
    const accrual = accruals[accruals.length - 1];
    const exp = active ? await getExpenseAccount(expense.category) : null;
    const accrualMatches =
      accruals.length === 1 &&
      accrual &&
      Math.abs(accrual.totalDebit - expense.amount) < 0.01 &&
      new Date(accrual.entryDate).getTime() === new Date(expense.expenseDate).getTime() &&
      // a new category can mean a different expense account
      (!exp || accrual.lines.some((l) => String(l.accountId) === String(exp._id)));

    if (!active || !accrualMatches) {
      for (const e of accruals) {
        await reverseEntryWithLedger(
          e,
          active ? 'Supplier bill edited' : 'Supplier bill cancelled or deleted',
          userId
        );
      }
    }

    const ap = await getApAccount();

    if (active && !accrualMatches) {
      if (!ap || !exp) {
        return { ok: false, message: 'Books not updated: set up an Accounts Payable and an expense account first' };
      }
      const je = await postJournalEntry({
        entryDate: expense.expenseDate,
        description: `${label}: ${what}`,
        source: 'provider_expense',
        referenceType: 'ProviderExpense',
        referenceId: expense._id,
        reference: ACCRUAL,
        currency: expense.currency,
        lines: [
          { accountCode: exp.accountId, debit: expense.amount, providerId: expense.provider ?? null },
          { accountCode: ap.accountId, credit: expense.amount, providerId: expense.provider ?? null },
        ],
        createdBy: userId ?? null,
      });
      await postLedgerEntry({
        accountCode: ap.accountId,
        partyType: expense.provider ? 'provider' : 'other',
        providerId: expense.provider ?? null,
        journalEntryId: je._id,
        entryDate: expense.expenseDate,
        description: `${label}: ${what}`,
        reference: expense.invoiceNo,
        referenceType: 'ProviderExpense',
        referenceId: expense._id,
        credit: expense.amount,
        dueDate: new Date(new Date(expense.expenseDate).getTime() + 30 * 86_400_000),
        providerExpenseId: expense._id,
      });
    }

    // ── Settlement (Dr AP / Cr Cash or Bank) ─────────────────────────
    const settlements = await findLiveEntries('ProviderExpense', expense._id, {
      source: 'payment',
    });
    const wantSettlement =
      active && expense.status === 'paid' && !(await isSettledByPayment(expense._id));
    const last = settlements[settlements.length - 1];
    // Old bills can be 'paid' without a paidAt; reuse the posted date so they
    // don't get re-posted on every save.
    const paidOn = expense.paidAt
      ? new Date(expense.paidAt)
      : last
      ? new Date(last.entryDate)
      : new Date();
    const money = wantSettlement ? await getMoneyAccountForMethod(expense.paymentMethod) : null;

    const settlementMatches =
      settlements.length === 1 &&
      last &&
      Math.abs(last.totalDebit - expense.amount) < 0.01 &&
      new Date(last.entryDate).getTime() === paidOn.getTime() &&
      (!money || last.lines.some((l) => String(l.accountId) === String(money._id)));

    if (!wantSettlement || !settlementMatches) {
      for (const e of settlements) {
        await reverseEntryWithLedger(e, 'Supplier bill payment changed', userId);
      }
    }

    if (wantSettlement && !settlementMatches) {
      if (!ap || !money) {
        return { ok: false, message: 'Payment not posted: set up a cash or bank account first' };
      }
      const je = await postJournalEntry({
        entryDate: paidOn,
        description: `Paid ${label}: ${what}`,
        source: 'payment',
        referenceType: 'ProviderExpense',
        referenceId: expense._id,
        reference: SETTLEMENT,
        currency: expense.currency,
        lines: [
          { accountCode: ap.accountId, debit: expense.amount, providerId: expense.provider ?? null },
          { accountCode: money.accountId, credit: expense.amount, providerId: expense.provider ?? null },
        ],
        createdBy: userId ?? null,
      });
      await postLedgerEntry({
        accountCode: ap.accountId,
        partyType: expense.provider ? 'provider' : 'other',
        providerId: expense.provider ?? null,
        journalEntryId: je._id,
        entryDate: paidOn,
        description: `Paid ${label}: ${what}`,
        reference: expense.invoiceNo,
        referenceType: 'ProviderExpense',
        referenceId: expense._id,
        debit: expense.amount,
        providerExpenseId: expense._id,
      });
    }

    return { ok: true };
  } catch (err: any) {
    console.warn('[GL] supplier bill sync failed:', expense?._id?.toString(), err?.message);
    return { ok: false, message: `Books not updated: ${err?.message || 'unknown error'}` };
  }
}
