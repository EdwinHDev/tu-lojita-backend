jest.mock('@nestjs/common/utils/load-package.util', () => ({
  loadPackage: (pkg: string) => require(pkg),
}));
jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => () => {},
}));

import { BadRequestException } from '@nestjs/common';
import { SubscriptionCron } from './cron/subscription.cron';
import { CompanySubscriptionService } from './subscription.service';
import { SubscriptionPaymentStatus, SubscriptionStatus } from './types';
import { StoreStatus } from 'src/store/types/status.enum';
import { BillingStatus, PaymentReportStatus } from 'src/commission/types';
import { StoreCommissionBilling } from 'src/commission/entities/store-commission-billing.entity';
import { CompanySubscription } from './entities/company-subscription.entity';
import { SubscriptionPayment } from './entities/subscription-payment.entity';
import { CommissionPaymentReport } from 'src/commission/entities/commission-payment-report.entity';
import { Store } from 'src/store/entities/store.entity';
import { StoreStrike } from 'src/store/entities/store-strike.entity';
import { OrderDispute } from 'src/order-dispute/entities/order-dispute.entity';

const MS_PER_DAY = 86_400_000;

describe('SubscriptionCron & CompanySubscriptionService Lifecycle', () => {
  describe('SubscriptionCron', () => {
    it('suspends only ACTIVE non-deleted stores, freezes deletionScheduledAt countdown, and preserves INACTIVE/CLOSED', async () => {
      const graceExpiredSub: any = {
        id: 'sub-1',
        status: SubscriptionStatus.GRACE_PERIOD,
        gracePeriodEnd: new Date(Date.now() - 3600_000),
        monthlyFee: 20,
        accumulatedDebt: 0,
        owner: { id: 'user-1', email: 'owner@test.com', firstName: 'Ana' },
        company: { id: 'comp-1', name: 'Empresa Test' },
      };

      const subscriptionRepository = {
        find: jest.fn(async ({ where }: any) => {
          if (
            where?.status === SubscriptionStatus.GRACE_PERIOD &&
            where?.gracePeriodEnd?._type === 'lessThanOrEqual'
          ) {
            return [graceExpiredSub];
          }
          return [];
        }),
        save: jest.fn(async (s) => s),
      };

      const settingsRepository = {
        findOne: jest.fn(async () => ({
          monthlyFee: 20,
          gracePeriodDays: 3,
          lateFee: 5,
        })),
      };

      const storeRepository = {
        update: jest.fn(async () => ({ affected: 1 })),
        find: jest.fn(async () => [
          {
            id: 'store-debt',
            name: 'Sede Centro',
            branchName: 'Centro',
            accumulatedCommissionDebt: 14.5,
          },
        ]),
      };

      const mailService = {
        sendSubscriptionPreExpirationReminder: jest.fn(async () => undefined),
        sendSubscriptionGracePeriodNotice: jest.fn(async () => undefined),
        sendSubscriptionSuspendedNotice: jest.fn(async () => undefined),
        sendSubscriptionPostSuspensionWeeklyReminder: jest.fn(
          async () => undefined,
        ),
      };

      const notificationService = {
        create: jest.fn(async () => undefined),
      };

      const cron = new SubscriptionCron(
        subscriptionRepository as any,
        settingsRepository as any,
        storeRepository as any,
        mailService as any,
        notificationService as any,
      );

      await cron.handleDailySubscriptionChecks();

      expect(graceExpiredSub.status).toBe(SubscriptionStatus.SUSPENDED);
      expect(graceExpiredSub.accumulatedDebt).toBe(5);
      expect(graceExpiredSub.suspendedAt).toBeInstanceOf(Date);
      expect(graceExpiredSub.postSuspensionEmailsSent).toBe(0);

      // 1st update: ONLY ACTIVE + non-deleted + no scheduled deletion -> SUSPENDED
      expect(storeRepository.update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          status: StoreStatus.ACTIVE,
          isDeleted: false,
          deletionScheduledAt: expect.objectContaining({ _type: 'isNull' }),
        }),
        { status: StoreStatus.SUSPENDED },
      );

      // 2nd update: freeze scheduled deletions via deletionPausedAt
      expect(storeRepository.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          isDeleted: false,
          deletionScheduledAt: expect.objectContaining({
            _type: 'not',
          }),
          deletionPausedAt: expect.objectContaining({ _type: 'isNull' }),
        }),
        expect.objectContaining({ deletionPausedAt: expect.any(Date) }),
      );

      expect(mailService.sendSubscriptionSuspendedNotice).toHaveBeenCalledWith(
        'owner@test.com',
        'Ana',
        5,
        expect.objectContaining({
          membershipFee: 20,
          commissionBranches: expect.arrayContaining([
            expect.objectContaining({ storeId: 'store-debt', totalDue: 14.5 }),
          ]),
        }),
      );
    });

    it('sends weekly email-only post-suspension reminders and permanently stops after 4 emails or >30 days', async () => {
      const eightDaysAgo = new Date(Date.now() - 8 * MS_PER_DAY);
      const thirtyOneDaysAgo = new Date(Date.now() - 31 * MS_PER_DAY);

      const subWeek4: any = {
        id: 'sub-w4',
        status: SubscriptionStatus.SUSPENDED,
        monthlyFee: 20,
        accumulatedDebt: 5,
        suspendedAt: new Date(Date.now() - 28 * MS_PER_DAY),
        postSuspensionEmailsSent: 3,
        lastPostSuspensionReminderAt: eightDaysAgo,
        postSuspensionRemindersStoppedAt: null,
        owner: { id: 'u1', email: 'w4@test.com', firstName: 'Luis' },
        company: { id: 'comp-w4' },
      };

      const subExpiredMonth: any = {
        id: 'sub-old',
        status: SubscriptionStatus.SUSPENDED,
        monthlyFee: 20,
        accumulatedDebt: 5,
        suspendedAt: thirtyOneDaysAgo,
        postSuspensionEmailsSent: 2,
        lastPostSuspensionReminderAt: eightDaysAgo,
        postSuspensionRemindersStoppedAt: null,
        owner: { id: 'u2', email: 'old@test.com', firstName: 'Pedro' },
        company: { id: 'comp-old' },
      };

      const subscriptionRepository = {
        find: jest.fn(async ({ where }: any) => {
          if (
            where?.status === SubscriptionStatus.SUSPENDED &&
            where?.postSuspensionRemindersStoppedAt?._type === 'isNull'
          ) {
            return [subWeek4, subExpiredMonth];
          }
          return [];
        }),
        save: jest.fn(async (s) => s),
      };

      const mailService = {
        sendSubscriptionPostSuspensionWeeklyReminder: jest.fn(
          async () => undefined,
        ),
      };

      const notificationService = {
        create: jest.fn(async () => undefined),
      };

      const cron = new SubscriptionCron(
        subscriptionRepository as any,
        { findOne: jest.fn(async () => ({ monthlyFee: 20, lateFee: 5 })) } as any,
        { find: jest.fn(async () => []) } as any,
        mailService as any,
        notificationService as any,
      );

      await cron.handleDailySubscriptionChecks();

      // subWeek4 sends 4th & final email, then sets hard stop
      expect(subWeek4.postSuspensionEmailsSent).toBe(4);
      expect(subWeek4.postSuspensionRemindersStoppedAt).toBeInstanceOf(Date);
      expect(
        mailService.sendSubscriptionPostSuspensionWeeklyReminder,
      ).toHaveBeenCalledTimes(1);
      expect(
        mailService.sendSubscriptionPostSuspensionWeeklyReminder,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'w4@test.com',
          weekNumber: 4,
          maxWeeks: 4,
          membershipFee: 20,
          membershipLateFee: 5,
        }),
      );

      // subExpiredMonth > 30d gets hard stopped with zero email sent
      expect(subExpiredMonth.postSuspensionEmailsSent).toBe(2);
      expect(subExpiredMonth.postSuspensionRemindersStoppedAt).toBeInstanceOf(
        Date,
      );

      // Zero push/in-app notifications after suspension
      expect(notificationService.create).not.toHaveBeenCalled();
    });
  });

  describe('CompanySubscriptionService unified billing & status restoration', () => {
    function buildService(opts?: {
      subscription?: any;
      stores?: any[];
      billings?: Record<string, any>;
      pendingSubPaymentRef?: any;
    }) {
      const sub = opts?.subscription ?? {
        id: 'sub-1',
        status: SubscriptionStatus.SUSPENDED,
        monthlyFee: 20,
        accumulatedDebt: 5,
        suspendedAt: new Date(Date.now() - 5 * MS_PER_DAY),
        company: { id: 'comp-1', name: 'Empresa Demo' },
        owner: { id: 'u1', email: 'owner@demo.com', firstName: 'Ana' },
        payments: [],
      };
      const stores = opts?.stores ?? [];
      const billings = opts?.billings ?? {};

      const subscriptionRepository = {
        findOne: jest.fn(async () => sub),
        save: jest.fn(async (e) => e),
        update: jest.fn(async (_id, patch) => Object.assign(sub, patch)),
        create: jest.fn((e) => e),
      };
      const paymentRepository = {
        findOne: jest.fn(async ({ where }: any) => {
          if (where?.referenceNumber) return opts?.pendingSubPaymentRef ?? null;
          return opts?.pendingSubPaymentRef ?? null;
        }),
        create: jest.fn((e) => ({ id: 'sp-new', ...e })),
        save: jest.fn(async (e) => e),
        update: jest.fn(async () => ({})),
      };
      const settingsRepository = {
        findOne: jest.fn(async () => ({
          monthlyFee: 20,
          gracePeriodDays: 3,
          lateFee: 5,
        })),
      };
      const paymentMethodRepository = {
        findOne: jest.fn(async () => ({ id: 'pm-1', title: 'Zelle' })),
      };
      const companyRepository = {
        findOne: jest.fn(async () => sub.company),
      };
      const storeRepository = {
        find: jest.fn(async () => stores),
        findOne: jest.fn(async ({ where }: any) =>
          stores.find((s) => s.id === where?.id) || null,
        ),
        save: jest.fn(async (s) => s),
      };
      const billingRepository = {
        findOne: jest.fn(async ({ where }: any) => {
          const sid = where?.store?.id;
          return billings[sid] || null;
        }),
        create: jest.fn((e) => ({ id: 'bill-created', ...e })),
        save: jest.fn(async (b) => b),
      };
      const commissionReportRepository = {
        findOne: jest.fn(async () => null),
        find: jest.fn(async () => []),
        create: jest.fn((e) => ({ id: 'cr-new', ...e })),
        save: jest.fn(async (r) => r),
      };

      const dataSource = {
        transaction: jest.fn(async (cb: any) =>
          cb({
            getRepository: (entity: any) => {
              if (entity === SubscriptionPayment) return paymentRepository;
              if (entity === CompanySubscription) return subscriptionRepository;
              if (entity === StoreCommissionBilling) return billingRepository;
              if (entity === CommissionPaymentReport)
                return commissionReportRepository;
              if (entity === Store) return storeRepository;
              if (entity === StoreStrike)
                return { count: jest.fn(async () => 0) };
              if (entity === OrderDispute)
                return {
                  createQueryBuilder: jest.fn(() => ({
                    innerJoin: jest.fn().mockReturnThis(),
                    where: jest.fn().mockReturnThis(),
                    andWhere: jest.fn().mockReturnThis(),
                    orderBy: jest.fn().mockReturnThis(),
                    take: jest.fn().mockReturnThis(),
                    getMany: jest.fn(async () => []),
                  })),
                };
              return null;
            },
          }),
        ),
      };

      const service = new CompanySubscriptionService(
        subscriptionRepository as any,
        paymentRepository as any,
        settingsRepository as any,
        paymentMethodRepository as any,
        companyRepository as any,
        storeRepository as any,
        {
          sendSubscriptionReceiptReceived: jest.fn(async () => undefined),
          sendSubscriptionActivated: jest.fn(async () => undefined),
          sendSubscriptionRejected: jest.fn(async () => undefined),
        } as any,
        {
          notifyAdminActionRequired: jest.fn(),
          notifyAdminBadgesChanged: jest.fn(),
        } as any,
        billingRepository as any,
        commissionReportRepository as any,
        dataSource as any,
      );

      return {
        service,
        sub,
        paymentRepository,
        commissionReportRepository,
        billingRepository,
      };
    }

    it('rejects mismatched total when reporting unified payment and persists allocations when valid', async () => {
      const storeA = {
        id: 'st-a',
        name: 'Sucursal A',
        branchName: 'Norte',
        status: StoreStatus.SUSPENDED,
        accumulatedCommissionDebt: 12.5,
      };
      const billingA = {
        id: 'bill-a',
        totalDue: 14,
        paidAmount: 0,
        fineAmount: 1.5,
        status: BillingStatus.SUSPENDED,
        store: storeA,
      };

      const { service, paymentRepository, commissionReportRepository } =
        buildService({
          stores: [storeA],
          billings: { 'st-a': billingA },
        });

      const user = { id: 'u1', email: 'owner@demo.com', firstName: 'Ana' } as any;

      await expect(
        service.reportPayment(user, {
          amount: 20, // missing $5 lateFee and $14 selected commissions
          paymentMethodId: 'pm-1',
          referenceNumber: 'REF-1001',
          receiptImageUrl: 'https://cdn.test/rec.jpg',
          selectedCommissionStoreIds: ['st-a'],
        }),
      ).rejects.toThrow(BadRequestException);

      const saved = await service.reportPayment(user, {
        amount: 39, // 20 + 5 + 14
        paymentMethodId: 'pm-1',
        referenceNumber: 'REF-1002',
        receiptImageUrl: 'https://cdn.test/rec.jpg',
        selectedCommissionStoreIds: ['st-a'],
      });

      expect(saved.amount).toBe(39);
      expect(saved.subscriptionBreakdownAmount).toBe(25);
      expect(saved.unifiedPaymentGroupId).toBeTruthy();
      expect(saved.commissionAllocations).toHaveLength(1);
      expect(commissionReportRepository.save).toHaveBeenCalled();
      expect(paymentRepository.save).toHaveBeenCalled();
      expect(billingA.status).toBe(BillingStatus.PAYMENT_REPORTED);
    });

    it('upon APPROVED membership: resumes paused countdown, keeps manual INACTIVE, keeps overdue-commission SUSPENDED, and activates clean ACTIVE branches', async () => {
      const now = Date.now();
      const pausedAt = new Date(now - 2 * MS_PER_DAY);
      const originalScheduledAt = new Date(now + 3 * MS_PER_DAY); // 5 days were left when paused!

      const storeCleanActive: any = {
        id: 's-clean',
        name: 'Clean',
        status: StoreStatus.SUSPENDED,
        isDeleted: false,
        isManuallyDeactivated: false,
        deletionScheduledAt: null,
        accumulatedCommissionDebt: 0,
      };
      const storeManualInactive: any = {
        id: 's-manual',
        name: 'Manual',
        status: StoreStatus.SUSPENDED,
        isDeleted: false,
        isManuallyDeactivated: true,
        deletionScheduledAt: null,
        accumulatedCommissionDebt: 0,
      };
      const storeCommissionSuspended: any = {
        id: 's-comm',
        name: 'Indebted',
        status: StoreStatus.SUSPENDED,
        isDeleted: false,
        isManuallyDeactivated: false,
        deletionScheduledAt: null,
        accumulatedCommissionDebt: 18,
      };
      const storePausedDeletion: any = {
        id: 's-del',
        name: 'Deleting',
        status: StoreStatus.INACTIVE,
        isDeleted: false,
        isManuallyDeactivated: false,
        deletionScheduledAt: originalScheduledAt,
        deletionPausedAt: pausedAt,
        accumulatedCommissionDebt: 0,
      };

      const sub: any = {
        id: 'sub-1',
        status: SubscriptionStatus.PENDING_VERIFICATION,
        monthlyFee: 20,
        accumulatedDebt: 5,
        suspendedAt: new Date(now - 4 * MS_PER_DAY),
        company: { id: 'comp-1', name: 'Empresa' },
        owner: { id: 'u1', email: 'owner@demo.com', firstName: 'Ana' },
      };

      const pendingPayment: any = {
        id: 'sp-1',
        amount: 25,
        status: SubscriptionPaymentStatus.PENDING_VERIFICATION,
        unifiedPaymentGroupId: null,
        subscription: sub,
      };

      const suspendedCommBillingRepo = {
        createQueryBuilder: jest.fn(() => {
          let currentStoreId = '';
          const qb: any = {
            innerJoin: jest.fn(() => qb),
            where: jest.fn((_q: string, params: any) => {
              currentStoreId = params?.storeId || '';
              return qb;
            }),
            andWhere: jest.fn(() => qb),
            getCount: jest.fn(async () =>
              currentStoreId === 's-comm' ? 1 : 0,
            ),
          };
          return qb;
        }),
      };

      const stores = [
        storeCleanActive,
        storeManualInactive,
        storeCommissionSuspended,
        storePausedDeletion,
      ];

      const { service } = buildService({
        subscription: sub,
        stores,
        pendingSubPaymentRef: pendingPayment,
      });

      // Override transaction to wire billingRepo with QueryBuilder for resolvePostSuspensionStoreStatus
      (service as any).dataSource = {
        transaction: jest.fn(async (cb: any) =>
          cb({
            getRepository: (entity: any) => {
              if (entity === SubscriptionPayment)
                return { save: jest.fn(async (p) => p) };
              if (entity === CompanySubscription)
                return {
                  update: jest.fn(async (_id, patch) =>
                    Object.assign(sub, patch),
                  ),
                  createQueryBuilder: jest.fn(() => ({
                    innerJoin: jest.fn().mockReturnThis(),
                    where: jest.fn().mockReturnThis(),
                    andWhere: jest.fn().mockReturnThis(),
                    getCount: jest.fn(async () => 0), // subscription is now ACTIVE
                  })),
                };
              if (entity === StoreCommissionBilling)
                return suspendedCommBillingRepo;
              if (entity === Store)
                return {
                  find: jest.fn(async () => stores),
                  save: jest.fn(async (s) => s),
                };
              if (entity === StoreStrike)
                return { count: jest.fn(async () => 0) };
              if (entity === OrderDispute)
                return {
                  createQueryBuilder: jest.fn(() => ({
                    innerJoin: jest.fn().mockReturnThis(),
                    where: jest.fn().mockReturnThis(),
                    andWhere: jest.fn().mockReturnThis(),
                    orderBy: jest.fn().mockReturnThis(),
                    take: jest.fn().mockReturnThis(),
                    getMany: jest.fn(async () => []),
                  })),
                };
              return null;
            },
          }),
        ),
      };

      await service.reviewPayment(
        'sp-1',
        { status: SubscriptionPaymentStatus.APPROVED },
        { id: 'admin-1' } as any,
      );

      expect(sub.status).toBe(SubscriptionStatus.ACTIVE);
      expect(sub.suspendedAt).toBeNull();
      expect(sub.postSuspensionEmailsSent).toBe(0);
      expect(storeCleanActive.status).toBe(StoreStatus.ACTIVE);
      expect(storeManualInactive.status).toBe(StoreStatus.INACTIVE);
      expect(storeCommissionSuspended.status).toBe(StoreStatus.SUSPENDED);
      expect(storePausedDeletion.status).toBe(StoreStatus.INACTIVE);
      expect(storePausedDeletion.deletionPausedAt).toBeNull();
      // Shifted forward by ~2 days paused duration => now + ~5 days
      expect(storePausedDeletion.deletionScheduledAt.getTime()).toBeGreaterThan(
        originalScheduledAt.getTime() + MS_PER_DAY,
      );
    });
  });
});
