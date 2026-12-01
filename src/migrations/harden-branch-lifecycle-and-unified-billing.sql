-- Migration: Harden branch lifecycle isolation, paused scheduled deletions,
-- unified subscription/commission payments, and bounded subscription reminders.

ALTER TABLE stores
  ADD COLUMN IF NOT EXISTS "isManuallyDeactivated" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "deletionPausedAt" timestamptz NULL;

-- Backfill existing manually deactivated stores (INACTIVE without scheduled deletion)
UPDATE stores
SET "isManuallyDeactivated" = true
WHERE status = 'INACTIVE'
  AND "isDeleted" = false
  AND "deletionScheduledAt" IS NULL;

ALTER TABLE company_subscriptions
  ADD COLUMN IF NOT EXISTS "suspendedAt" timestamptz NULL,
  ADD COLUMN IF NOT EXISTS "postSuspensionEmailsSent" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastPostSuspensionReminderAt" timestamptz NULL,
  ADD COLUMN IF NOT EXISTS "postSuspensionRemindersStoppedAt" timestamptz NULL,
  ADD COLUMN IF NOT EXISTS "lastPreExpirationReminderKey" varchar(64) NULL;

-- Backfill suspendedAt for any currently suspended subscriptions without timestamp
UPDATE company_subscriptions
SET "suspendedAt" = COALESCE("gracePeriodEnd", "updatedAt", NOW())
WHERE status = 'SUSPENDED'
  AND "suspendedAt" IS NULL;

ALTER TABLE subscription_payments
  ADD COLUMN IF NOT EXISTS "unifiedPaymentGroupId" uuid NULL,
  ADD COLUMN IF NOT EXISTS "subscriptionBreakdownAmount" decimal(12, 2) NULL,
  ADD COLUMN IF NOT EXISTS "commissionAllocations" jsonb NULL;

ALTER TABLE commission_payment_reports
  ADD COLUMN IF NOT EXISTS "unifiedPaymentGroupId" uuid NULL;
