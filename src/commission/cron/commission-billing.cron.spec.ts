jest.mock('@nestjs/common/utils/load-package.util', () => ({
  loadPackage: jest.fn(),
}));

jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => () => undefined,
}));

jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => undefined,
}));

import { CommissionBillingCron } from './commission-billing.cron';
import { BillingStatus, FineType, PaymentReportStatus } from '../types';
import { StoreStatus } from 'src/store/types/status.enum';
import { NotificationType } from 'src/notification/entities/notification.entity';

describe('CommissionBillingCron', () => {
  let cron: CommissionBillingCron;
  let mockBillingRepo: any;
  let mockSettingsRepo: any;
  let mockStoreRepo: any;
  let mockOrderRepo: any;
  let mockReportRepo: any;
  let mockPaymentMethodRepo: any;
  let mockMailService: any;
  let mockNotificationService: any;
  let mockPlatformSettingsService: any;

  beforeEach(() => {
    jest.useFakeTimers();
    mockBillingRepo = {
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation((dto) => ({ id: 'bill-new', ...dto })),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    };
    mockSettingsRepo = {
      findOne: jest.fn().mockResolvedValue({
        isEnabled: true,
        gracePeriodDays: 3,
        fineType: FineType.PERCENTAGE,
        fineValue: 10,
      }),
    };
    mockStoreRepo = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    };
    mockOrderRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    mockReportRepo = {
      count: jest.fn().mockResolvedValue(0),
      find: jest.fn().mockResolvedValue([]),
    };
    mockPaymentMethodRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'pm-1',
          title: 'Pago Móvil',
          accountDetails: { banco: 'Banesco', telefono: '0414-1234567' },
        },
      ]),
    };
    mockMailService = {
      sendWeeklyCommissionInvoice: jest.fn().mockResolvedValue(undefined),
      sendCommissionPreCutReminder: jest.fn().mockResolvedValue(undefined),
      sendCommissionGraceReminder: jest.fn().mockResolvedValue(undefined),
      sendStoreSuspendedForCommissions: jest.fn().mockResolvedValue(undefined),
    };
    mockNotificationService = {
      create: jest.fn().mockResolvedValue(undefined),
      hasNotificationForTargetSince: jest.fn().mockResolvedValue(false),
    };
    mockPlatformSettingsService = {
      getExchangeRateConfig: jest.fn().mockResolvedValue({
        rate: 50,
        currency: 'USD',
      }),
    };

    cron = new CommissionBillingCron(
      mockBillingRepo,
      mockSettingsRepo,
      mockStoreRepo,
      mockOrderRepo,
      mockReportRepo,
      mockPaymentMethodRepo,
      mockMailService,
      mockNotificationService,
      mockPlatformSettingsService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends Sat/Sun pre-cut weekend reminder via email + single live notification when debt > 0', async () => {
    // Saturday 2026-11-14 09:00 AM VET (13:00 UTC)
    jest.setSystemTime(new Date('2026-11-14T13:00:00.000Z'));

    mockStoreRepo.find.mockResolvedValue([
      {
        id: 'store-1',
        name: 'Bodega Central',
        status: StoreStatus.ACTIVE,
        isCommissionExempt: false,
        accumulatedCommissionDebt: 15,
        owner: null,
        company: { owner: { id: 'owner-1', email: 'dueno@bodega.com' } },
      },
    ]);

    await cron.handleDailyCommissionReminders();

    expect(mockMailService.sendCommissionPreCutReminder).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'dueno@bodega.com',
        storeName: 'Bodega Central',
        accumulatedAmount: 15,
        gracePeriodDays: 3,
      }),
    );
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'owner-1',
        storeId: 'store-1',
        type: NotificationType.COMMISSION_DEBT_REMINDER,
        targetId: 'precut:store-1:2026-11-16',
        channelType: 'COMMISSION_DEBT',
      }),
    );
  });

  it('sends grace countdown reminder and skips stores with pending payment review', async () => {
    // Tuesday 2026-11-10 09:00 AM VET (due Wednesday 2026-11-11 23:59 VET => D-1)
    jest.setSystemTime(new Date('2026-11-10T13:00:00.000Z'));

    mockBillingRepo.find
      .mockResolvedValueOnce([
        {
          id: 'bill-active',
          commissionAmount: 40,
          totalDue: 40,
          paidAmount: 0,
          dueDate: new Date('2026-11-12T03:59:59.000Z'),
          gracePeriodEndDate: new Date('2026-11-12T03:59:59.000Z'),
          status: BillingStatus.PENDING,
          store: {
            id: 'store-a',
            name: 'Tienda A',
            status: StoreStatus.ACTIVE,
            isCommissionExempt: false,
            owner: { id: 'user-a', email: 'a@example.com' },
          },
        },
        {
          id: 'bill-pending-review',
          commissionAmount: 20,
          totalDue: 20,
          paidAmount: 0,
          dueDate: new Date('2026-11-12T03:59:59.000Z'),
          gracePeriodEndDate: new Date('2026-11-12T03:59:59.000Z'),
          status: BillingStatus.PENDING,
          store: {
            id: 'store-b',
            name: 'Tienda B',
            status: StoreStatus.ACTIVE,
            isCommissionExempt: false,
            owner: { id: 'user-b', email: 'b@example.com' },
          },
        },
      ])
      .mockResolvedValueOnce([]);

    mockReportRepo.count.mockImplementation(async (opts: any) =>
      opts?.where?.billing?.store?.id === 'store-b' ? 1 : 0,
    );

    await cron.handleDailyCommissionReminders();

    expect(mockMailService.sendCommissionGraceReminder).toHaveBeenCalledTimes(1);
    expect(mockMailService.sendCommissionGraceReminder).toHaveBeenCalledWith(
      'a@example.com',
      'Tienda A',
      40,
      expect.objectContaining({ daysRemaining: 1, finePreviewAmount: 4 }),
    );
    expect(mockNotificationService.create).toHaveBeenCalledTimes(1);
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: 'bill-active',
        storeId: 'store-a',
        type: NotificationType.COMMISSION_DEBT_REMINDER,
        body: expect.stringMatching(/al menos 6 horas antes.*confirman manualmente/i),
      }),
    );
  });

  it('sends Wednesday 18:00 VET friendly pre-cutoff notice advising manual confirmation margin and advance payment', async () => {
    // Wednesday 2026-11-11 18:00 VET (22:00 UTC)
    jest.setSystemTime(new Date('2026-11-11T22:00:00.000Z'));

    mockBillingRepo.find.mockResolvedValueOnce([
      {
        id: 'bill-wed',
        commissionAmount: 50,
        totalDue: 50,
        paidAmount: 0,
        dueDate: new Date('2026-11-12T03:59:59.000Z'),
        gracePeriodEndDate: new Date('2026-11-12T03:59:59.000Z'),
        status: BillingStatus.PENDING,
        store: {
          id: 'store-wed',
          name: 'Tienda Miércoles',
          status: StoreStatus.ACTIVE,
          isCommissionExempt: false,
          owner: { id: 'user-wed', email: 'wed@example.com' },
        },
      },
    ]);

    await cron.handleWednesdayAfternoonPreCutoffReminder();

    expect(mockMailService.sendCommissionGraceReminder).toHaveBeenCalledWith(
      'wed@example.com',
      'Tienda Miércoles',
      50,
      expect.objectContaining({
        daysRemaining: 0,
        finePreviewAmount: 5,
        isFinalCutoffNotice: true,
        bufferHours: 5,
      }),
    );
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-wed',
        storeId: 'store-wed',
        targetId: 'bill-wed',
        type: NotificationType.COMMISSION_DEBT_REMINDER,
        body: expect.stringMatching(/confirmación manual.*al menos 6 horas/i),
      }),
    );
  });

  it('suspends expired billings nightly, adds fine, sends email and emits STORE_SUSPENDED push/in-app', async () => {
    jest.setSystemTime(new Date('2026-11-12T03:59:30.000Z'));

    const billing = {
      id: 'bill-exp',
      commissionAmount: 50,
      fineAmount: 0,
      totalDue: 50,
      paidAmount: 0,
      gracePeriodEndDate: new Date('2026-11-12T03:00:00.000Z'),
      status: BillingStatus.PENDING,
      store: {
        id: 'store-exp',
        name: 'Moda Sur',
        status: StoreStatus.ACTIVE,
        isCommissionExempt: false,
        accumulatedCommissionDebt: 50,
        owner: { id: 'user-exp', email: 'moda@example.com' },
      },
    };
    mockBillingRepo.find.mockResolvedValueOnce([billing]);

    await cron.handleCommissionSuspensionAndFines();

    expect(billing.status).toBe(BillingStatus.SUSPENDED);
    expect(billing.fineAmount).toBe(5);
    expect(billing.store.status).toBe(StoreStatus.SUSPENDED);
    expect(billing.store.accumulatedCommissionDebt).toBe(55);

    expect(
      mockMailService.sendStoreSuspendedForCommissions,
    ).toHaveBeenCalledWith(
      'moda@example.com',
      'Moda Sur',
      55,
      5,
      expect.objectContaining({ baseCommission: 50 }),
    );
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-exp',
        storeId: 'store-exp',
        targetId: 'store-exp',
        type: NotificationType.STORE_SUSPENDED,
        channelType: 'COMMISSION_DEBT',
        suspensionReason: 'COMMISSION_DEBT',
      }),
    );
  });

  it('consolidates Monday commission collection with Wednesday 23:59:59.999 VET cutoff, excludes PAID orders, and avoids duplicate open billings', async () => {
    // Monday 2026-11-16 00:00 VET (04:00 UTC)
    jest.setSystemTime(new Date('2026-11-16T04:00:00.000Z'));

    mockStoreRepo.find.mockResolvedValue([
      {
        id: 'store-mon',
        name: 'Tienda Lunes',
        status: StoreStatus.ACTIVE,
        isCommissionExempt: false,
        accumulatedCommissionDebt: 35,
        owner: { id: 'owner-mon', email: 'lunes@example.com' },
      },
    ]);

    const existingOpenBilling: any = {
      id: 'bill-existing',
      commissionAmount: 20,
      fineAmount: 0,
      totalDue: 20,
      paidAmount: 0,
      status: BillingStatus.OVERDUE,
      associatedOrderIds: ['ord-old'],
    };

    mockBillingRepo.find
      .mockResolvedValueOnce([
        {
          id: 'bill-paid-prev',
          status: BillingStatus.PAID,
          associatedOrderIds: ['ord-paid-1'],
        },
      ]) // paidBillings
      .mockResolvedValueOnce([existingOpenBilling]); // existingOpenBillings

    mockOrderRepo.find.mockResolvedValue([
      { id: 'ord-paid-1', finalAmount: 100, platformCommissionAmount: 5 },
      { id: 'ord-unpaid-2', finalAmount: 600, platformCommissionAmount: 35 },
    ]);

    const res = await cron.handleWeeklyCommissionCut();

    expect(res).toEqual({ processedStores: 1, notifiedStores: 1 });
    expect(mockBillingRepo.create).not.toHaveBeenCalled();
    expect(existingOpenBilling.commissionAmount).toBe(35);
    expect(existingOpenBilling.totalDue).toBe(35);
    expect(existingOpenBilling.associatedOrderIds).toEqual(['ord-unpaid-2']);
    expect(existingOpenBilling.status).toBe(BillingStatus.PENDING);
    // Wednesday 2026-11-18 23:59:59.999 VET = 2026-11-19T03:59:59.999Z
    expect(existingOpenBilling.gracePeriodEndDate.toISOString()).toBe(
      '2026-11-19T03:59:59.999Z',
    );
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'owner-mon',
        storeId: 'store-mon',
        targetId: 'bill-existing',
        title: expect.stringContaining('Ventana de pago abierta (Lun–Mié)'),
      }),
    );
  });

  it('sends subtle friendly Sunday pre-notice explaining Monday opens Mon–Wed payment window and advising 6h advance payment', async () => {
    // Sunday 2026-11-15 09:00 VET (13:00 UTC)
    jest.setSystemTime(new Date('2026-11-15T13:00:00.000Z'));
    mockBillingRepo.find.mockResolvedValue([]);
    mockStoreRepo.find.mockResolvedValue([
      {
        id: 'store-sun',
        name: 'Café Sol',
        status: StoreStatus.ACTIVE,
        isCommissionExempt: false,
        accumulatedCommissionDebt: 18,
        owner: { id: 'user-sun', email: 'sol@example.com' },
      },
    ]);

    await cron.handleDailyCommissionReminders();

    expect(mockMailService.sendCommissionPreCutReminder).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'sol@example.com',
        storeName: 'Café Sol',
        accumulatedAmount: 18,
        cutDateLabel: 'mañana lunes',
        bufferHours: 5,
      }),
    );
    expect(mockNotificationService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 'store-sun',
        title: expect.stringContaining('Período de pago abre mañana lunes'),
        body: expect.stringMatching(
          /inicia tu período amigable de pago de lunes a miércoles.*al menos 6 horas antes/i,
        ),
      }),
    );
    const createdNotif = mockNotificationService.create.mock.calls[0][0];
    expect(createdNotif.body.toLowerCase()).not.toContain('se vence');
    expect(createdNotif.body.toLowerCase()).not.toContain('corte semanal se generará');
  });

  it('protects PENDING_REVIEW reports created >= bufferHours before cutoff from automatic suspension and fines', async () => {
    // Wednesday cutoff: 2026-11-12T03:59:59.999Z (23:59:59 VET)
    // With 5h buffer, deadline is 2026-11-11T22:59:59.999Z (18:59:59 VET)
    const cutoffDate = new Date('2026-11-12T03:59:59.999Z');
    jest.setSystemTime(new Date('2026-11-12T04:00:00.000Z'));

    const store: any = {
      id: 'store-early',
      name: 'Tienda Cumplida',
      status: StoreStatus.ACTIVE,
      isCommissionExempt: false,
      accumulatedCommissionDebt: 40,
      owner: { id: 'user-early', email: 'early@example.com' },
    };
    const billing: any = {
      id: 'bill-early',
      commissionAmount: 40,
      fineAmount: 0,
      totalDue: 40,
      paidAmount: 0,
      gracePeriodEndDate: cutoffDate,
      dueDate: cutoffDate,
      status: BillingStatus.PENDING,
      store,
    };

    mockSettingsRepo.findOne.mockResolvedValue({
      isEnabled: true,
      gracePeriodDays: 3,
      fineType: FineType.PERCENTAGE,
      fineValue: 10,
      paymentConfirmationBufferHours: 5,
    });
    mockBillingRepo.find.mockResolvedValueOnce([billing]);
    mockReportRepo.find.mockResolvedValueOnce([
      {
        id: 'rep-early',
        status: PaymentReportStatus.PENDING_REVIEW,
        createdAt: new Date('2026-11-11T22:00:00.000Z'), // 6h before cutoff
      },
    ]);

    const res = await cron.handleCommissionSuspensionAndFines();

    expect(res).toEqual({ suspendedStoresCount: 0, totalFinesApplied: 0 });
    expect(store.status).toBe(StoreStatus.ACTIVE);
    expect(billing.fineAmount).toBe(0);
    expect(mockStoreRepo.save).not.toHaveBeenCalled();
  });

  it('fines and suspends stores whose PENDING_REVIEW report was submitted inside the final confirmation buffer window', async () => {
    // Wednesday cutoff: 2026-11-12T03:59:59.999Z (23:59:59 VET)
    // Report uploaded only 2 hours before cutoff (< 5h buffer)
    const cutoffDate = new Date('2026-11-12T03:59:59.999Z');
    jest.setSystemTime(new Date('2026-11-12T04:00:00.000Z'));

    const store: any = {
      id: 'store-late',
      name: 'Tienda Última Hora',
      status: StoreStatus.ACTIVE,
      isCommissionExempt: false,
      accumulatedCommissionDebt: 50,
      owner: { id: 'user-late', email: 'late@example.com' },
    };
    const billing: any = {
      id: 'bill-late',
      commissionAmount: 50,
      fineAmount: 0,
      totalDue: 50,
      paidAmount: 0,
      gracePeriodEndDate: cutoffDate,
      dueDate: cutoffDate,
      status: BillingStatus.PENDING,
      store,
    };

    mockSettingsRepo.findOne.mockResolvedValue({
      isEnabled: true,
      gracePeriodDays: 3,
      fineType: FineType.PERCENTAGE,
      fineValue: 10,
      paymentConfirmationBufferHours: 5,
    });
    mockBillingRepo.find.mockResolvedValueOnce([billing]);
    mockReportRepo.find.mockResolvedValueOnce([
      {
        id: 'rep-late',
        status: PaymentReportStatus.PENDING_REVIEW,
        createdAt: new Date('2026-11-12T02:00:00.000Z'), // ~2h before cutoff
      },
    ]);

    const res = await cron.handleCommissionSuspensionAndFines();

    expect(res).toEqual({ suspendedStoresCount: 1, totalFinesApplied: 5 });
    expect(store.status).toBe(StoreStatus.SUSPENDED);
    expect(billing.fineAmount).toBe(5);
    expect(billing.totalDue).toBe(55);
    expect(billing.status).toBe(BillingStatus.SUSPENDED);
  });
});
