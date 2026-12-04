-- A fixed asset can leave the business before its useful life ends (broken, sold). From
-- disposed_on it is off the balance sheet and stops depreciating; its book value on the day
-- before goes to profit and loss that month, less what a sale brought in. The sale itself is
-- an income transaction with source_type 'asset_sale' and source_id = assets.id.
ALTER TABLE assets
  ADD COLUMN disposed_on DATE,
  ADD CONSTRAINT assets_disposed_after_acquired
    CHECK (disposed_on IS NULL OR disposed_on >= acquired_on);

ALTER TABLE transactions DROP CONSTRAINT transactions_source_type_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_source_type_check CHECK (source_type IN
  ('manual', 'sale', 'receivable_payment', 'payable_payment', 'recurring', 'import', 'restock',
   'asset', 'asset_sale'));
