import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pool, withTx } from '../db/pool.js';
import * as transactions from '../db/transactions.js';
import { getAccountBalance } from '../db/accounts.js';
import { getAsset } from '../db/assets.js';
import { changedFields, writeAudit } from '../db/audit.js';
import { config } from '../config.js';
import { AppError, conflict, fieldError, notFound, unprocessable } from '../lib/errors.js';
import { requireActiveAccount } from './accounts.js';
import { deleteAssetWith, updateAssetWith } from './assets.js';
import { requireActiveCategory } from './categories.js';
import { syncSaleSettlement, voidSaleWith } from './sales.js';

const SAME_ACCOUNT = 'Akun asal dan tujuan harus berbeda.';
const SYSTEM_SOURCE =
  'Transaksi ini dibuat dari pembayaran piutang atau hutang. Nominal, akun, dan tanggalnya tidak bisa diubah.';
const NO_DELETE_SOURCE =
  'Transaksi ini dibuat dari pembayaran piutang atau hutang. Tidak bisa dihapus.';
const ASSET_EXCLUDED = 'Pembelian harta tidak bisa dikecualikan dari laporan.';
const ASSET_SALE_LOCKED =
  'Transaksi ini dibuat dari penjualan harta. Ubah nominal, akun, tanggal, atau kategorinya dari halaman Harta.';
const FIXED_CATEGORY = 'Kategori transaksi otomatis ini tidak bisa diubah.';
const NO_CONTACT = 'Kontak tidak bisa dipilih lagi.';
/* Sales and stock purchases drive profit; their category decides how profit is counted. */
const FIXED_CATEGORY_SOURCES = new Set(['sale', 'restock']);
/* Old debt payments settle a debt that no longer has a screen; they stay as they are. */
const LOCKED_SOURCES = new Set(['receivable_payment', 'payable_payment']);
/* An asset's error names its own fields; the form shows them on the transaction's. */
const ASSET_TO_TRANSACTION_FIELD = {
  cost: 'amount',
  acquired_on: 'occurred_on',
  paid_from_account_id: 'account_id',
  purchase_category_id: 'category_id',
};

async function syncAssetPurchase(client, actor, assetId, next) {
  const asset = await getAsset(client, actor.business_id, assetId);
  if (!asset) throw notFound('Harta tidak ditemukan.');
  try {
    await updateAssetWith(client, actor, assetId, {
      kind: asset.kind,
      group_name: asset.group_name,
      name: asset.name,
      useful_life_months: asset.useful_life_months,
      expense_category_id: asset.expense_category_id,
      cost: next.amount,
      acquired_on: next.occurred_on,
      paid_from_account_id: next.account_id,
      purchase_category_id: next.category_id,
    });
  } catch (error) {
    if (!(error instanceof AppError) || !error.fields) throw error;
    const fields = Object.fromEntries(
      Object.entries(error.fields).map(([key, message]) => [
        ASSET_TO_TRANSACTION_FIELD[key] ?? key,
        message,
      ]),
    );
    throw new AppError(error.status, error.code, error.message, fields);
  }
}

function normalizeTags(tags) {
  return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
}

/**
 * Checks every referenced account and category belongs to the business and may be used.
 * A reference that is unchanged from `before` was already checked when it was stored, so an
 * archived account or category does not block editing the rest of an old record.
 */
async function validateLinks(client, businessId, body, before = null) {
  const unchanged = (field) => before && body[field] === before[field];
  if (!unchanged('account_id')) await requireActiveAccount(client, businessId, body.account_id);
  if (body.type === 'transfer') {
    if (!body.transfer_account_id) {
      throw fieldError('transfer_account_id', 'Pilih akun tujuan.');
    }
    if (body.transfer_account_id === body.account_id) {
      throw fieldError('transfer_account_id', SAME_ACCOUNT);
    }
    if (!unchanged('transfer_account_id')) {
      await requireActiveAccount(
        client,
        businessId,
        body.transfer_account_id,
        'transfer_account_id',
      );
    }
    return;
  }
  if (!body.category_id) throw fieldError('category_id', 'Pilih kategori.');
  if (!unchanged('category_id')) {
    await requireActiveCategory(client, businessId, body.category_id, body.type);
  }
}

/** Contacts are retired: a record may keep the contact it already has, or drop it. */
function checkContact(contactId, before = null) {
  if (contactId && contactId !== (before?.contact_id ?? null)) {
    throw fieldError('contact_id', NO_CONTACT);
  }
}

async function withBalance(client, actor, transactionId, accountId) {
  const transaction = await transactions.getTransaction(client, actor.business_id, transactionId);
  return {
    transaction,
    account_balance: await getAccountBalance(client, actor.business_id, accountId),
  };
}

export async function createTransaction(actor, body) {
  checkContact(body.contact_id);
  return withTx(async (client) => {
    await validateLinks(client, actor.business_id, body);
    const id = await transactions.insertTransaction(client, {
      ...body,
      businessId: actor.business_id,
      transfer_account_id: body.type === 'transfer' ? body.transfer_account_id : null,
      category_id: body.type === 'transfer' ? null : body.category_id,
      created_by: actor.id,
    });
    await transactions.replaceTags(client, actor.business_id, id, normalizeTags(body.tags));
    await writeAudit(client, {
      businessId: actor.business_id,
      userId: actor.id,
      action: 'create',
      entityType: 'transaction',
      entityId: id,
      detail: { type: body.type, amount: body.amount, occurred_on: body.occurred_on },
    });
    return withBalance(client, actor, id, body.account_id);
  });
}

export async function listTransactions(actor, filters) {
  return transactions.listTransactions(pool, actor.business_id, filters);
}

async function requireVisible(q, actor, transactionId) {
  const transaction = await transactions.getTransaction(q, actor.business_id, transactionId);
  if (!transaction) throw notFound('Transaksi tidak ditemukan.');
  return transaction;
}

export const getTransaction = (actor, transactionId) => requireVisible(pool, actor, transactionId);

export async function updateTransaction(actor, transactionId, body) {
  return withTx(async (client) => {
    const before = await requireVisible(client, actor, transactionId);

    const next = {
      type: before.type,
      amount: body.amount,
      account_id: body.account_id,
      transfer_account_id: before.type === 'transfer' ? body.transfer_account_id : null,
      category_id: before.type === 'transfer' ? null : body.category_id,
      contact_id: body.contact_id,
      occurred_on: body.occurred_on,
      note: body.note,
      is_excluded: body.is_excluded ?? before.is_excluded,
    };

    checkContact(next.contact_id, before);
    if (before.source_type === 'manual') {
      await validateLinks(client, actor.business_id, next, before);
    } else if (before.source_type === 'asset_sale') {
      // The disposal on the asset is the record; only the note and tags change here.
      const changed = ['amount', 'account_id', 'category_id', 'occurred_on', 'is_excluded'].some(
        (field) => next[field] !== before[field],
      );
      if (changed) throw unprocessable(ASSET_SALE_LOCKED, 'SYSTEM_TRANSACTION');
    } else if (before.source_type === 'asset') {
      // The asset is the record: the edit goes through it, with the register's own checks.
      if (next.is_excluded !== before.is_excluded) {
        throw unprocessable(ASSET_EXCLUDED, 'SYSTEM_TRANSACTION');
      }
      await syncAssetPurchase(client, actor, before.source_id, next);
    } else {
      const money = next.amount !== before.amount || next.account_id !== before.account_id;
      if (
        LOCKED_SOURCES.has(before.source_type) &&
        (money || next.occurred_on !== before.occurred_on)
      ) {
        throw unprocessable(SYSTEM_SOURCE, 'SYSTEM_TRANSACTION');
      }
      const categoryChanged = next.category_id !== before.category_id;
      if (categoryChanged && FIXED_CATEGORY_SOURCES.has(before.source_type)) {
        throw unprocessable(FIXED_CATEGORY, 'SYSTEM_TRANSACTION');
      }
      if (next.account_id !== before.account_id) {
        await requireActiveAccount(client, actor.business_id, next.account_id);
      }
      if (categoryChanged && before.type !== 'transfer') {
        if (!next.category_id) throw fieldError('category_id', 'Pilih kategori.');
        await requireActiveCategory(client, actor.business_id, next.category_id, before.type);
      }
      if (before.source_type === 'sale') {
        await syncSaleSettlement(client, actor, before.source_id, next);
      }
    }

    await transactions.updateTransaction(client, actor.business_id, transactionId, next);
    await transactions.replaceTags(
      client,
      actor.business_id,
      transactionId,
      normalizeTags(body.tags),
    );
    const compared = { ...next };
    delete compared.type;
    await writeAudit(client, {
      businessId: actor.business_id,
      userId: actor.id,
      action: 'update',
      entityType: 'transaction',
      entityId: transactionId,
      detail: changedFields(before, { ...compared, tags: normalizeTags(body.tags).sort() }),
    });
    return withBalance(client, actor, transactionId, next.account_id);
  });
}

export async function deleteTransaction(actor, transactionId) {
  await withTx(async (client) => {
    const transaction = await requireVisible(client, actor, transactionId);
    if (LOCKED_SOURCES.has(transaction.source_type)) {
      throw conflict(NO_DELETE_SOURCE, 'SYSTEM_TRANSACTION');
    }
    // Revenue and the asset register are read from the record, so it goes with its money.
    if (transaction.source_type === 'sale') {
      await voidSaleWith(client, actor, transaction.source_id);
      return;
    }
    if (transaction.source_type === 'asset') {
      await deleteAssetWith(client, actor, transaction.source_id);
      return;
    }
    await transactions.softDeleteTransaction(client, actor.business_id, transactionId);
    await writeAudit(client, {
      businessId: actor.business_id,
      userId: actor.id,
      action: 'delete',
      entityType: 'transaction',
      entityId: transactionId,
      detail: { amount: transaction.amount, occurred_on: transaction.occurred_on },
    });
  });
}

const IMAGE_SIGNATURES = [
  {
    mime: 'image/jpeg',
    ext: 'jpg',
    matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: 'image/png',
    ext: 'png',
    matches: (b) => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    matches: (b) =>
      b.subarray(0, 4).toString('latin1') === 'RIFF' &&
      b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
];

/** Checks the real file type from its bytes, not the name or declared type. */
export function detectImageType(buffer) {
  return IMAGE_SIGNATURES.find((signature) => signature.matches(buffer));
}

export async function attachReceipt(actor, transactionId, file) {
  if (!file) throw fieldError('receipt', 'Pilih foto struk.');
  const imageType = detectImageType(file.buffer);
  if (!imageType) throw fieldError('receipt', 'Foto harus berformat JPEG, PNG, atau WebP.');

  await requireVisible(pool, actor, transactionId);

  const relativePath = path.join(
    actor.business_id,
    `${randomBytes(16).toString('hex')}.${imageType.ext}`,
  );
  const absolutePath = path.join(config.uploadDir, relativePath);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, file.buffer);

  await withTx(async (client) => {
    const attachmentId = await transactions.insertAttachment(client, actor.business_id, {
      file_path: relativePath,
      mime_type: imageType.mime,
      size_bytes: file.size,
    });
    await transactions.setAttachment(client, actor.business_id, transactionId, attachmentId);
    await writeAudit(client, {
      businessId: actor.business_id,
      userId: actor.id,
      action: 'update',
      entityType: 'transaction',
      entityId: transactionId,
      detail: { receipt: { new: attachmentId } },
    });
  });
  return requireVisible(pool, actor, transactionId);
}

export async function getReceipt(actor, transactionId) {
  const transaction = await requireVisible(pool, actor, transactionId);
  if (!transaction.attachment_id) throw notFound('Transaksi ini belum punya foto.');
  const attachment = await transactions.getAttachment(
    pool,
    actor.business_id,
    transaction.attachment_id,
  );
  return {
    absolutePath: path.resolve(config.uploadDir, attachment.file_path),
    mimeType: attachment.mime_type,
  };
}
