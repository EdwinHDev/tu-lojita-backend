import { DataSource, EntityManager, MoreThan } from 'typeorm';
import { Store } from '../entities/store.entity';
import { StoreStatus } from '../types/status.enum';
import { StoreCommissionBilling } from 'src/commission/entities/store-commission-billing.entity';
import { BillingStatus } from 'src/commission/types';
import { CompanySubscription } from 'src/subscription/entities/company-subscription.entity';
import { SubscriptionStatus } from 'src/subscription/types';
import { StoreStrike } from '../entities/store-strike.entity';
import { OrderDispute } from 'src/order-dispute/entities/order-dispute.entity';
import { DisputePenaltyType } from 'src/order-dispute/types/dispute.enum';

export interface PostSuspensionResolutionOptions {
  ignoreManualAdminSuspend?: boolean;
  companyId?: string | null;
}

function safeGetRepo<T extends object>(
  source: Pick<DataSource, 'getRepository'> | EntityManager,
  entity: new () => T,
) {
  try {
    return source.getRepository(entity);
  } catch {
    return null;
  }
}

/**
 * Evaluates all independent suspension causes on a store before transitioning out of SUSPENDED.
 * Never promotes manually deactivated (`isManuallyDeactivated`), deletion-scheduled, or closed stores to ACTIVE.
 */
export async function resolvePostSuspensionStoreStatus(
  source: Pick<DataSource, 'getRepository'> | EntityManager,
  store: Store,
  options?: PostSuspensionResolutionOptions,
): Promise<StoreStatus> {
  if (store.isDeleted) {
    return StoreStatus.CLOSED;
  }

  if (!source || typeof source.getRepository !== 'function') {
    return store.isManuallyDeactivated || store.deletionScheduledAt != null
      ? StoreStatus.INACTIVE
      : StoreStatus.ACTIVE;
  }

  const now = new Date();
  const localDebt =
    parseFloat(store.accumulatedCommissionDebt?.toString() || '0') || 0;

  // 1. Check own commission suspension (billing SUSPENDED or past grace cutoff with debt)
  const billingRepo = safeGetRepo(source, StoreCommissionBilling);
  if (billingRepo && typeof billingRepo.createQueryBuilder === 'function') {
    const suspendedBillingCount = await billingRepo
      .createQueryBuilder('billing')
      .innerJoin('billing.store', 'billingStore')
      .where('billingStore.id = :storeId', { storeId: store.id })
      .andWhere('billing.status = :status', {
        status: BillingStatus.SUSPENDED,
      })
      .getCount();

    if (suspendedBillingCount > 0) {
      return StoreStatus.SUSPENDED;
    }

    if (localDebt > 0) {
      const overdueExpiredCount = await billingRepo
        .createQueryBuilder('billing')
        .innerJoin('billing.store', 'billingStore')
        .where('billingStore.id = :storeId', { storeId: store.id })
        .andWhere('billing.status IN (:...statuses)', {
          statuses: [BillingStatus.PENDING, BillingStatus.OVERDUE],
        })
        .andWhere(
          'COALESCE(billing."gracePeriodEndDate", billing."dueDate") <= :now',
          { now },
        )
        .getCount();

      if (overdueExpiredCount > 0) {
        return StoreStatus.SUSPENDED;
      }
    }
  }

  // 2. Check company subscription suspension
  const companyId = options?.companyId ?? store.company?.id;
  if (companyId) {
    const subscriptionRepo = safeGetRepo(source, CompanySubscription);
    if (
      subscriptionRepo &&
      typeof subscriptionRepo.createQueryBuilder === 'function'
    ) {
      const suspendedSubCount = await subscriptionRepo
        .createQueryBuilder('sub')
        .innerJoin('sub.company', 'subCompany')
        .where('subCompany.id = :companyId', { companyId })
        .andWhere('sub.status = :suspended', {
          suspended: SubscriptionStatus.SUSPENDED,
        })
        .getCount();

      if (suspendedSubCount > 0) {
        return StoreStatus.SUSPENDED;
      }
    }
  }

  // 3. Check active strikes >= 3
  const strikeRepo = safeGetRepo(source, StoreStrike);
  if (strikeRepo && typeof strikeRepo.count === 'function') {
    const activeStrikes = await strikeRepo.count({
      where: {
        storeId: store.id,
        isRevoked: false,
        expiresAt: MoreThan(now),
      },
    });
    if (activeStrikes >= 3) {
      return StoreStatus.SUSPENDED;
    }
  }

  // 4. Check active temporal dispute suspension window (unless admin explicitly lifted suspension)
  if (!options?.ignoreManualAdminSuspend) {
    const disputeRepo = safeGetRepo(source, OrderDispute);
    if (disputeRepo && typeof disputeRepo.createQueryBuilder === 'function') {
      const recentSuspensions = await disputeRepo
        .createQueryBuilder('dispute')
        .innerJoin('dispute.order', 'order')
        .where('order.storeId = :storeId', { storeId: store.id })
        .andWhere('dispute.merchantPenalty IN (:...penalties)', {
          penalties: [
            DisputePenaltyType.SUSPEND_7_DAYS,
            DisputePenaltyType.SUSPEND_15_DAYS,
            DisputePenaltyType.SUSPEND_30_DAYS,
          ],
        })
        .orderBy('dispute.updatedAt', 'DESC')
        .take(5)
        .getMany();

      for (const d of recentSuspensions) {
        const days =
          d.merchantPenalty === DisputePenaltyType.SUSPEND_7_DAYS
            ? 7
            : d.merchantPenalty === DisputePenaltyType.SUSPEND_15_DAYS
              ? 15
              : 30;
        const baseDate = d.resolvedAt || d.updatedAt;
        if (baseDate) {
          const until = new Date(
            new Date(baseDate).getTime() + days * 24 * 60 * 60 * 1000,
          );
          if (until > now) {
            return StoreStatus.SUSPENDED;
          }
        }
      }
    }
  }

  // 5. Never activate manually deactivated or scheduled-deletion stores
  if (store.isManuallyDeactivated || store.deletionScheduledAt != null) {
    return StoreStatus.INACTIVE;
  }

  return StoreStatus.ACTIVE;
}
