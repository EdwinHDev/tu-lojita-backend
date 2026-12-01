import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, LessThanOrEqual, MoreThan } from 'typeorm';
import { StoreCommissionBilling } from '../entities/store-commission-billing.entity';
import { CommissionSettings } from '../entities/commission-settings.entity';
import { CommissionPaymentReport } from '../entities/commission-payment-report.entity';
import { PlatformPaymentMethod } from '../entities/platform-payment-method.entity';
import { Store } from 'src/store/entities/store.entity';
import { StoreStatus } from 'src/store/types/status.enum';
import { Order } from 'src/order/entities/order.entity';
import { OrderStatus } from 'src/order/types';
import {
  BillingStatus,
  FineType,
  PaymentReportStatus,
} from '../types';
import { MailService } from 'src/common/mail/mail.service';
import { NotificationService } from 'src/notification/notification.service';
import { NotificationType } from 'src/notification/entities/notification.entity';
import { PlatformSettingsService } from 'src/platform-settings/platform-settings.service';
import {
  ExchangeRateEmailContext,
  formatDualPrice,
} from 'src/common/utils/currency-format.utils';
import {
  formatDateInTimezone,
  getLocalDate,
  getStartOfTodayInTimezone,
} from 'src/common/utils/timezone.utils';
import { User } from 'src/user/entities/user.entity';

const CARACAS_TZ = 'America/Caracas';
const MS_PER_DAY = 86_400_000;

@Injectable()
export class CommissionBillingCron {
  private readonly logger = new Logger(CommissionBillingCron.name);

  constructor(
    @InjectRepository(StoreCommissionBilling)
    private readonly billingRepository: Repository<StoreCommissionBilling>,
    @InjectRepository(CommissionSettings)
    private readonly settingsRepository: Repository<CommissionSettings>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(CommissionPaymentReport)
    private readonly reportRepository: Repository<CommissionPaymentReport>,
    @InjectRepository(PlatformPaymentMethod)
    private readonly paymentMethodRepository: Repository<PlatformPaymentMethod>,
    private readonly mailService: MailService,
    private readonly notificationService: NotificationService,
    @Optional()
    private readonly platformSettingsService?: PlatformSettingsService,
  ) {}

  private resolveStoreOwner(store?: Store | null): User | null {
    return store?.owner || store?.company?.owner || null;
  }

  private calculateFineAmount(
    baseCommission: number,
    settings?: CommissionSettings | null,
  ): number {
    if (!baseCommission || baseCommission <= 0) return 0;
    const fineType = settings?.fineType || FineType.PERCENTAGE;
    const fineValue = parseFloat(settings?.fineValue?.toString() || '10');
    if (fineType === FineType.PERCENTAGE) {
      return Math.round(((baseCommission * fineValue) / 100) * 100) / 100;
    }
    return Math.round(fineValue * 100) / 100;
  }

  private async getRateContext(): Promise<ExchangeRateEmailContext | null> {
    if (!this.platformSettingsService) return null;
    try {
      return await this.platformSettingsService.getExchangeRateConfig();
    } catch {
      return null;
    }
  }

  private async getPaymentMethodsSummary(): Promise<string[]> {
    try {
      const methods = await this.paymentMethodRepository.find({
        where: { isActive: true },
        order: { createdAt: 'ASC' },
      });
      return methods.slice(0, 4).map((m) => {
        const details = Object.values(m.accountDetails || {})
          .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
          .slice(0, 3)
          .join(' · ');
        return details ? `${m.title}: ${details}` : m.title;
      });
    } catch {
      return [];
    }
  }

  private async hasPendingPaymentReport(storeId: string): Promise<boolean> {
    const count = await this.reportRepository.count({
      where: {
        billing: { store: { id: storeId } },
        status: PaymentReportStatus.PENDING_REVIEW,
      },
    });
    return count > 0;
  }

  private resolveBufferHours(settings?: CommissionSettings | null): number {
    const raw = settings?.paymentConfirmationBufferHours;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      return 5;
    }
    return Math.max(0, Math.min(24, Math.round(raw)));
  }

  private resolveRecommendedAdvanceHours(bufferHours: number): number {
    return Math.max(6, bufferHours);
  }

  private buildGraceReminderNotification(params: {
    storeName: string;
    amountDual: string;
    fineDual: string;
    dueDateLabel: string;
    daysRemaining: number;
    bufferHours: number;
  }): { title: string; body: string } {
    const {
      storeName,
      amountDual,
      fineDual,
      dueDateLabel,
      daysRemaining,
      bufferHours,
    } = params;
    const recommendedHours = this.resolveRecommendedAdvanceHours(bufferHours);
    const confirmationMargin =
      bufferHours > 0
        ? ` (los pagos se confirman manualmente y requieren al menos ${bufferHours} h de margen)`
        : ' (los pagos requieren confirmación administrativa manual)';

    if (daysRemaining <= 0) {
      return {
        title: `Hoy miércoles cierra tu ventana de pago (11:59 PM VET) · ${storeName}`,
        body: `Saldo pendiente: ${amountDual}. Intenta pagar y reportar al menos ${recommendedHours} horas antes del cierre${confirmationMargin}. Si no se logra confirmar antes de las 11:59 PM VET, se aplicará un recargo de ${fineDual} y una pausa temporal.`,
      };
    }

    if (daysRemaining === 1) {
      return {
        title: `Mañana miércoles cierra tu período de pago · ${storeName}`,
        body: `Saldo pendiente: ${amountDual} (cierre mañana miércoles ${dueDateLabel} a las 11:59 PM VET). Te sugerimos pagar al menos ${recommendedHours} horas antes${confirmationMargin} para evitar recargos de ${fineDual} y pausas temporales.`,
      };
    }

    return {
      title: `Período de pago Lun–Mié abierto · ${storeName}`,
      body: `Saldo pendiente: ${amountDual} (cierra el miércoles ${dueDateLabel} a las 11:59 PM VET). Tienes estos días para pagar con calma; recuerda reportar tu comprobante al menos ${recommendedHours} horas antes del cierre para evitar recargos de ${fineDual}.`,
    };
  }

  /**
   * Un reporte PENDING_REVIEW protege del corte automático solo si se envió al menos
   * `bufferHours` horas antes de `cutoffDate` (ventana de confirmación manual).
   * Quienes reportan dentro del margen final igual se suspenden y multan al cierre
   * si el administrador aún no ha confirmado el pago a las 23:59 VET.
   */
  private async hasProtectedPendingPaymentReport(
    storeId: string,
    cutoffDate: Date | null | undefined,
    bufferHours: number,
  ): Promise<boolean> {
    if (bufferHours <= 0 || !cutoffDate) {
      return this.hasPendingPaymentReport(storeId);
    }

    if (typeof this.reportRepository.find !== 'function') {
      return this.hasPendingPaymentReport(storeId);
    }

    const reports = await this.reportRepository.find({
      where: {
        billing: { store: { id: storeId } },
        status: PaymentReportStatus.PENDING_REVIEW,
      },
      order: { createdAt: 'ASC' },
    });
    if (!reports || reports.length === 0) {
      return false;
    }

    const bufferDeadlineMs =
      new Date(cutoffDate).getTime() - bufferHours * 3_600_000;

    return reports.some((report) => {
      if (!report.createdAt) return true;
      return new Date(report.createdAt).getTime() <= bufferDeadlineMs;
    });
  }

  private getCaracasDayOfWeek(date: Date = new Date()): number {
    const loc = getLocalDate(date, CARACAS_TZ);
    return new Date(Date.UTC(loc.year, loc.month, loc.day)).getUTCDay();
  }

  private getNextMondayIsoKey(date: Date = new Date()): string {
    const loc = getLocalDate(date, CARACAS_TZ);
    const utcDay = new Date(Date.UTC(loc.year, loc.month, loc.day)).getUTCDay();
    const daysToMonday = utcDay === 0 ? 1 : (8 - utcDay) % 7 || 7;
    const mondayUtc = new Date(
      Date.UTC(loc.year, loc.month, loc.day + daysToMonday),
    );
    return mondayUtc.toISOString().slice(0, 10);
  }

  private getDaysRemainingCaracas(dueDate: Date, now: Date): number {
    const dueStart = getStartOfTodayInTimezone(new Date(dueDate), CARACAS_TZ);
    const todayStart = getStartOfTodayInTimezone(now, CARACAS_TZ);
    return Math.max(
      0,
      Math.round((dueStart.getTime() - todayStart.getTime()) / MS_PER_DAY),
    );
  }

  getCaracasCutoffDate(
    now: Date = new Date(),
    gracePeriodDays: number = 3,
  ): Date {
    const loc = getLocalDate(now, CARACAS_TZ);
    const utcDay = new Date(Date.UTC(loc.year, loc.month, loc.day)).getUTCDay();
    // Si estamos en Lunes (1), Martes (2) o Miércoles (3), anclar al Lunes de esta semana
    // para que el período de gracia de toda tienda con deuda sea de Lunes a Miércoles 23:59:59.999 VET.
    const offsetToMonday =
      utcDay >= 1 && utcDay <= 3 ? -(utcDay - 1) : 0;
    const effectiveGrace = Math.max(1, Number(gracePeriodDays) || 3);
    const targetUtc = new Date(
      Date.UTC(
        loc.year,
        loc.month,
        loc.day + offsetToMonday + (effectiveGrace - 1),
      ),
    );
    const y = targetUtc.getUTCFullYear();
    const m = String(targetUtc.getUTCMonth() + 1).padStart(2, '0');
    const d = String(targetUtc.getUTCDate()).padStart(2, '0');
    return new Date(`${y}-${m}-${d}T23:59:59.999-04:00`);
  }

  private async alreadyNotifiedToday(
    targetId: string,
    startOfToday: Date,
  ): Promise<boolean> {
    return this.notificationService.hasNotificationForTargetSince(
      NotificationType.COMMISSION_DEBT_REMINDER,
      targetId,
      startOfToday,
    );
  }

  // 1. Inicio de Cobro Semanal (Período de Gracia Lunes a Miércoles): Todos los lunes a las 00:00 VET
  // Nota: Los lunes SIEMPRE se cobra (se consolida el estado de cuenta e inicia la gracia Lunes-Miércoles).
  // NO se corta el lunes; el corte/suspensión se ejecuta el miércoles a las 23:59 VET.
  @Cron('0 0 * * 1', { timeZone: CARACAS_TZ })
  async handleWeeklyCommissionCut() {
    this.logger.log(
      'Iniciando cobro semanal de comisiones e inicio de gracia Lunes-Miércoles (00:00 VET)...',
    );

    const settings = await this.settingsRepository.findOne({ where: {} });
    if (!settings || !settings.isEnabled) {
      this.logger.log(
        'Las comisiones están desactivadas globalmente. Se omite cobro semanal.',
      );
      return { processedStores: 0, notifiedStores: 0 };
    }

    const stores = await this.storeRepository.find({
      where: { isDeleted: false },
      relations: ['owner', 'company', 'company.owner'],
    });
    const gracePeriodDays = settings.gracePeriodDays || 3;
    const rateContext = await this.getRateContext();
    const paymentMethodsSummary = await this.getPaymentMethodsSummary();

    const now = new Date();
    const periodStart = new Date(now.getTime() - 7 * MS_PER_DAY);
    const dueDate = this.getCaracasCutoffDate(now, gracePeriodDays);

    let processedStores = 0;
    let notifiedStores = 0;

    for (const store of stores) {
      if (store.isCommissionExempt) continue;

      const debt = parseFloat(
        store.accumulatedCommissionDebt?.toString() || '0',
      );
      if (debt <= 0) continue;

      // Excluir órdenes ya liquidadas en estados de cuenta PAID anteriores
      const paidBillings = await this.billingRepository.find({
        where: {
          store: { id: store.id },
          status: BillingStatus.PAID,
        },
      });
      const settledOrderIds = new Set<string>();
      for (const pb of paidBillings || []) {
        if (Array.isArray(pb.associatedOrderIds)) {
          for (const oid of pb.associatedOrderIds) {
            settledOrderIds.add(oid);
          }
        }
      }

      const allEligibleOrders = await this.orderRepository.find({
        where: {
          store: { id: store.id },
          status: In([OrderStatus.FULLY_PAID, OrderStatus.PARTIALLY_PAID]),
          isCommissionVoided: false,
          platformCommissionAmount: MoreThan(0),
        },
      });
      const orders = (allEligibleOrders || []).filter(
        (o) => !settledOrderIds.has(o.id),
      );

      const totalSales = orders.reduce(
        (sum, o) => sum + parseFloat(o.finalAmount?.toString() || '0'),
        0,
      );

      // Consolidar en una única factura abierta por tienda para evitar duplicar estados de cuenta
      const existingOpenBillings = await this.billingRepository.find({
        where: {
          store: { id: store.id },
          status: In([
            BillingStatus.PENDING,
            BillingStatus.PAYMENT_REPORTED,
            BillingStatus.OVERDUE,
            BillingStatus.SUSPENDED,
          ]),
        },
        order: { createdAt: 'DESC' },
      });

      let savedBilling: StoreCommissionBilling;
      const existingOpen = existingOpenBillings?.[0] || null;

      if (existingOpen) {
        const existingFine = parseFloat(
          existingOpen.fineAmount?.toString() || '0',
        );
        const existingPaid = parseFloat(
          existingOpen.paidAmount?.toString() || '0',
        );
        const baseComm = Math.max(
          0,
          Math.round((debt + existingPaid - existingFine) * 100) / 100,
        );
        existingOpen.periodEndDate = now;
        existingOpen.totalSalesAmount = totalSales;
        existingOpen.commissionAmount = baseComm;
        existingOpen.totalDue = Math.round((debt + existingPaid) * 100) / 100;
        existingOpen.associatedOrderIds = orders.map((o) => o.id);
        if (store.status !== StoreStatus.SUSPENDED) {
          existingOpen.dueDate = dueDate;
          existingOpen.gracePeriodEndDate = dueDate;
          if (existingOpen.status !== BillingStatus.PAYMENT_REPORTED) {
            existingOpen.status = BillingStatus.PENDING;
          }
        }
        savedBilling = await this.billingRepository.save(existingOpen);
      } else {
        const billing = this.billingRepository.create({
          store,
          periodStartDate: periodStart,
          periodEndDate: now,
          totalSalesAmount: totalSales,
          commissionAmount: debt,
          fineAmount: 0,
          totalDue: debt,
          paidAmount: 0,
          dueDate,
          gracePeriodEndDate: dueDate,
          status: BillingStatus.PENDING,
          associatedOrderIds: orders.map((o) => o.id),
        });
        savedBilling = await this.billingRepository.save(billing);
      }

      processedStores++;
      this.logger.log(
        `Cobro semanal consolidado para tienda ${store.name} (ID: ${store.id}) por monto de $${debt}`,
      );

      if (await this.hasPendingPaymentReport(store.id)) continue;

      const owner = this.resolveStoreOwner(store);
      const bufferHours = this.resolveBufferHours(settings);
      const recommendedHours = this.resolveRecommendedAdvanceHours(bufferHours);
      const finePreview = this.calculateFineAmount(debt, settings);
      const amountDual = formatDualPrice(debt, rateContext).combined;
      const fineDual = formatDualPrice(finePreview, rateContext).combined;
      const dueDateLabel = formatDateInTimezone(dueDate, CARACAS_TZ);

      if (owner?.email) {
        await this.mailService.sendWeeklyCommissionInvoice(
          owner.email,
          store.name,
          debt,
          dueDate,
          {
            gracePeriodDays,
            finePreviewAmount: finePreview,
            paymentMethodsSummary,
            bufferHours,
          },
        );
      }

      if (owner?.id) {
        await this.notificationService.create({
          userId: owner.id,
          storeId: store.id,
          type: NotificationType.COMMISSION_DEBT_REMINDER,
          targetId: savedBilling.id,
          channelType: 'COMMISSION_DEBT',
          title: `Ventana de pago abierta (Lun–Mié) · ${store.name}`,
          body: `Comisiones acumuladas: ${amountDual}. Ya inició tu período semanal de pago de lunes a miércoles (cierra el ${dueDateLabel} a las 11:59 PM VET). Intenta pagar al menos ${recommendedHours} horas antes para confirmar tu comprobante a tiempo y evitar recargos de ${fineDual}.`,
        });
        notifiedStores++;
      }
    }

    return { processedStores, notifiedStores };
  }

  // 2. Recordatorios Diarios (Pre-corte fin de semana, período de gracia y mora): Todos los días 09:00 AM VET
  @Cron('0 9 * * *', { timeZone: CARACAS_TZ })
  async handleDailyCommissionReminders() {
    this.logger.log(
      'Ejecutando recordatorios diarios de comisiones (09:00 AM VET)...',
    );

    const settings = await this.settingsRepository.findOne({ where: {} });
    if (!settings || !settings.isEnabled) {
      this.logger.log(
        'Las comisiones están desactivadas globalmente. Se omiten recordatorios diarios.',
      );
      return;
    }

    const now = new Date();
    const startOfToday = getStartOfTodayInTimezone(now, CARACAS_TZ);
    const rateContext = await this.getRateContext();
    const paymentMethodsSummary = await this.getPaymentMethodsSummary();
    const gracePeriodDays = settings.gracePeriodDays || 3;
    const bufferHours = this.resolveBufferHours(settings);
    const recommendedHours = this.resolveRecommendedAdvanceHours(bufferHours);

    const coveredStoreIds = new Set<string>();

    // A) Facturas activas en período de gracia (PENDING / OVERDUE)
    const activeBillings = await this.billingRepository.find({
      where: {
        status: In([BillingStatus.PENDING, BillingStatus.OVERDUE]),
      },
      relations: ['store', 'store.owner', 'store.company', 'store.company.owner'],
      order: { createdAt: 'DESC' },
    });

    for (const billing of activeBillings) {
      const store = billing.store;
      if (
        !store ||
        store.isDeleted ||
        store.isCommissionExempt ||
        billing.status === BillingStatus.SUSPENDED
      ) {
        continue;
      }

      coveredStoreIds.add(store.id);

      const remainingDue = Math.max(
        0,
        Math.round(
          (parseFloat(billing.totalDue?.toString() || '0') -
            parseFloat(billing.paidAmount?.toString() || '0')) *
            100,
        ) / 100,
      );
      if (remainingDue <= 0) continue;

      if (await this.hasPendingPaymentReport(store.id)) continue;
      if (await this.alreadyNotifiedToday(billing.id, startOfToday)) continue;

      const owner = this.resolveStoreOwner(store);
      const graceEnd = billing.gracePeriodEndDate || billing.dueDate;
      const daysRemaining = this.getDaysRemainingCaracas(graceEnd, now);
      const finePreview = this.calculateFineAmount(remainingDue, settings);
      const amountDual = formatDualPrice(remainingDue, rateContext).combined;
      const fineDual = formatDualPrice(finePreview, rateContext).combined;
      const dueDateLabel = formatDateInTimezone(new Date(graceEnd), CARACAS_TZ);

      if (owner?.email) {
        await this.mailService.sendCommissionGraceReminder(
          owner.email,
          store.name,
          remainingDue,
          {
            daysRemaining,
            dueDate: new Date(graceEnd),
            finePreviewAmount: finePreview,
            paymentMethodsSummary,
            bufferHours,
          },
        );
      }

      if (owner?.id) {
        const reminderCopy = this.buildGraceReminderNotification({
          storeName: store.name,
          amountDual,
          fineDual,
          dueDateLabel,
          daysRemaining,
          bufferHours,
        });

        await this.notificationService.create({
          userId: owner.id,
          storeId: store.id,
          type: NotificationType.COMMISSION_DEBT_REMINDER,
          targetId: billing.id,
          channelType: 'COMMISSION_DEBT',
          title: reminderCopy.title,
          body: reminderCopy.body,
        });
      }
    }

    // A.2) Catch-up Lunes a Miércoles: Tiendas no eliminadas con deuda > 0 que aún no tenían factura abierta
    // (incluye tiendas suspendidas por membresía para que sus comisiones sigan su ciclo normal)
    const dayOfWeek = this.getCaracasDayOfWeek(now);
    if (dayOfWeek >= 1 && dayOfWeek <= 3) {
      const uncoveredStoresWithDebt = await this.storeRepository.find({
        where: {
          status: In([StoreStatus.ACTIVE, StoreStatus.SUSPENDED]),
          isDeleted: false,
          isCommissionExempt: false,
          accumulatedCommissionDebt: MoreThan(0),
        },
        relations: ['owner', 'company', 'company.owner'],
      });

      const cutoffDate = this.getCaracasCutoffDate(now, gracePeriodDays);
      for (const store of uncoveredStoresWithDebt || []) {
        if (coveredStoreIds.has(store.id)) continue;
        if (await this.hasPendingPaymentReport(store.id)) continue;

        const debt = parseFloat(
          store.accumulatedCommissionDebt?.toString() || '0',
        );
        if (debt <= 0) continue;

        const newBilling = this.billingRepository.create({
          store,
          periodStartDate: new Date(now.getTime() - 7 * MS_PER_DAY),
          periodEndDate: now,
          totalSalesAmount: 0,
          commissionAmount: debt,
          fineAmount: 0,
          totalDue: debt,
          paidAmount: 0,
          dueDate: cutoffDate,
          gracePeriodEndDate: cutoffDate,
          status: BillingStatus.PENDING,
          associatedOrderIds: [],
        });
        const savedBilling = await this.billingRepository.save(newBilling);
        coveredStoreIds.add(store.id);

        if (await this.alreadyNotifiedToday(savedBilling.id, startOfToday)) {
          continue;
        }

        const owner = this.resolveStoreOwner(store);
        const daysRemaining = this.getDaysRemainingCaracas(cutoffDate, now);
        const finePreview = this.calculateFineAmount(debt, settings);
        const amountDual = formatDualPrice(debt, rateContext).combined;
        const fineDual = formatDualPrice(finePreview, rateContext).combined;
        const dueDateLabel = formatDateInTimezone(cutoffDate, CARACAS_TZ);

        if (owner?.email) {
          await this.mailService.sendCommissionGraceReminder(
            owner.email,
            store.name,
            debt,
            {
              daysRemaining,
              dueDate: cutoffDate,
              finePreviewAmount: finePreview,
              paymentMethodsSummary,
              bufferHours,
            },
          );
        }

        if (owner?.id) {
          const reminderCopy = this.buildGraceReminderNotification({
            storeName: store.name,
            amountDual,
            fineDual,
            dueDateLabel,
            daysRemaining,
            bufferHours,
          });

          await this.notificationService.create({
            userId: owner.id,
            storeId: store.id,
            type: NotificationType.COMMISSION_DEBT_REMINDER,
            targetId: savedBilling.id,
            channelType: 'COMMISSION_DEBT',
            title: reminderCopy.title,
            body: reminderCopy.body,
          });
        }
      }
    }

    // B) Tiendas ya SUSPENDIDAS con facturas impagas (recordatorio diario de reactivación)
    const suspendedBillings = await this.billingRepository.find({
      where: {
        status: In([
          BillingStatus.SUSPENDED,
          BillingStatus.OVERDUE,
          BillingStatus.PENDING,
        ]),
      },
      relations: ['store', 'store.owner', 'store.company', 'store.company.owner'],
      order: { createdAt: 'DESC' },
    });

    for (const billing of suspendedBillings) {
      const store = billing.store;
      if (
        !store ||
        store.isDeleted ||
        store.status !== StoreStatus.SUSPENDED ||
        billing.status === BillingStatus.PENDING
      ) {
        continue;
      }
      if (store.isCommissionExempt || coveredStoreIds.has(store.id)) continue;

      coveredStoreIds.add(store.id);

      const totalDue = Math.max(
        0,
        Math.round(
          (parseFloat(billing.totalDue?.toString() || '0') -
            parseFloat(billing.paidAmount?.toString() || '0')) *
            100,
        ) / 100,
      );
      if (totalDue <= 0) continue;

      if (await this.hasPendingPaymentReport(store.id)) continue;
      if (await this.alreadyNotifiedToday(billing.id, startOfToday)) continue;

      const fineAmount = parseFloat(billing.fineAmount?.toString() || '0');
      const baseCommission = Math.max(
        0,
        Math.round((totalDue - fineAmount) * 100) / 100,
      );
      const owner = this.resolveStoreOwner(store);
      const totalDual = formatDualPrice(totalDue, rateContext).combined;

      if (owner?.email) {
        await this.mailService.sendStoreSuspendedForCommissions(
          owner.email,
          store.name,
          totalDue,
          fineAmount,
          {
            baseCommission,
            isDailyReminder: true,
            paymentMethodsSummary,
          },
        );
      }

      if (owner?.id) {
        await this.notificationService.create({
          userId: owner.id,
          storeId: store.id,
          type: NotificationType.COMMISSION_DEBT_REMINDER,
          targetId: billing.id,
          channelType: 'COMMISSION_DEBT',
          title: `Tienda suspendida por mora · ${store.name}`,
          body: `Tu tienda sigue oculta al público. Total por regularizar: ${totalDual}. Toca para ver cómo pagar y reactivarla automáticamente.`,
        });
      }
    }

    // C) Pre-cobro de fin de semana (Sábado = 6, Domingo = 0 en America/Caracas)
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      const storesWithDebt = await this.storeRepository.find({
        where: {
          status: In([StoreStatus.ACTIVE, StoreStatus.SUSPENDED]),
          isDeleted: false,
          isCommissionExempt: false,
          accumulatedCommissionDebt: MoreThan(0),
        },
        relations: ['owner', 'company', 'company.owner'],
      });

      const nextMondayKey = this.getNextMondayIsoKey(now);

      for (const store of storesWithDebt) {
        if (coveredStoreIds.has(store.id)) continue;

        const openBillingCount = await this.billingRepository.count({
          where: {
            store: { id: store.id },
            status: In([
              BillingStatus.PENDING,
              BillingStatus.OVERDUE,
              BillingStatus.PAYMENT_REPORTED,
              BillingStatus.SUSPENDED,
            ]),
          },
        });
        if (openBillingCount > 0) continue;
        if (await this.hasPendingPaymentReport(store.id)) continue;

        const precutTargetId = `precut:${store.id}:${nextMondayKey}`;
        if (await this.alreadyNotifiedToday(precutTargetId, startOfToday)) {
          continue;
        }

        const debt = parseFloat(
          store.accumulatedCommissionDebt?.toString() || '0',
        );
        if (debt <= 0) continue;

        const owner = this.resolveStoreOwner(store);
        const amountDual = formatDualPrice(debt, rateContext).combined;
        const cutLabel = dayOfWeek === 0 ? 'mañana lunes' : 'este lunes';

        if (owner?.email) {
          await this.mailService.sendCommissionPreCutReminder({
            email: owner.email,
            storeName: store.name,
            accumulatedAmount: debt,
            cutDateLabel: cutLabel,
            gracePeriodDays,
            paymentMethodsSummary,
            bufferHours,
          });
        }

        if (owner?.id) {
          await this.notificationService.create({
            userId: owner.id,
            storeId: store.id,
            type: NotificationType.COMMISSION_DEBT_REMINDER,
            targetId: precutTargetId,
            channelType: 'COMMISSION_DEBT',
            title: `Período de pago abre ${cutLabel} · ${store.name}`,
            body: `Acumulas ${amountDual} en comisiones recientes. ${cutLabel === 'mañana lunes' ? 'Mañana lunes' : 'Este lunes'} inicia tu período amigable de pago de lunes a miércoles (${gracePeriodDays} días para pagar sin recargos ni pausas). Cierra el miércoles 11:59 PM VET; te sugerimos pagar al menos ${recommendedHours} horas antes para confirmar tu comprobante a tiempo.`,
          });
        }
      }
    }
  }

  // 2.B) Aviso Urgente de Miércoles por la Tarde (06:00 PM VET, 6 horas antes del corte de las 11:59 PM)
  @Cron('0 18 * * 3', { timeZone: CARACAS_TZ })
  async handleWednesdayAfternoonPreCutoffReminder() {
    this.logger.log(
      'Ejecutando aviso urgente pre-corte de miércoles (06:00 PM VET)...',
    );

    const settings = await this.settingsRepository.findOne({ where: {} });
    if (!settings || !settings.isEnabled) return;

    const now = new Date();
    const sixHoursAgo = new Date(now.getTime() - 6 * 3_600_000);
    const rateContext = await this.getRateContext();
    const paymentMethodsSummary = await this.getPaymentMethodsSummary();

    const activeBillings = await this.billingRepository.find({
      where: {
        status: In([BillingStatus.PENDING, BillingStatus.OVERDUE]),
      },
      relations: ['store', 'store.owner', 'store.company', 'store.company.owner'],
      order: { createdAt: 'DESC' },
    });

    for (const billing of activeBillings) {
      const store = billing.store;
      if (
        !store ||
        store.isDeleted ||
        store.isCommissionExempt ||
        billing.status === BillingStatus.SUSPENDED
      ) {
        continue;
      }

      const remainingDue = Math.max(
        0,
        Math.round(
          (parseFloat(billing.totalDue?.toString() || '0') -
            parseFloat(billing.paidAmount?.toString() || '0')) *
            100,
        ) / 100,
      );
      if (remainingDue <= 0) continue;
      if (await this.hasPendingPaymentReport(store.id)) continue;
      if (await this.alreadyNotifiedToday(billing.id, sixHoursAgo)) continue;

      const owner = this.resolveStoreOwner(store);
      const bufferHours = this.resolveBufferHours(settings);
      const recommendedHours = this.resolveRecommendedAdvanceHours(bufferHours);
      const graceEnd = billing.gracePeriodEndDate || billing.dueDate;
      const finePreview = this.calculateFineAmount(remainingDue, settings);
      const amountDual = formatDualPrice(remainingDue, rateContext).combined;
      const fineDual = formatDualPrice(finePreview, rateContext).combined;

      if (owner?.email) {
        await this.mailService.sendCommissionGraceReminder(
          owner.email,
          store.name,
          remainingDue,
          {
            daysRemaining: 0,
            dueDate: new Date(graceEnd),
            finePreviewAmount: finePreview,
            paymentMethodsSummary,
            isFinalCutoffNotice: true,
            bufferHours,
          },
        );
      }

      if (owner?.id) {
        await this.notificationService.create({
          userId: owner.id,
          storeId: store.id,
          type: NotificationType.COMMISSION_DEBT_REMINDER,
          targetId: billing.id,
          channelType: 'COMMISSION_DEBT',
          title: `Aviso amistoso: Cierre hoy 11:59 PM VET · ${store.name}`,
          body: `Tu saldo pendiente es ${amountDual}. Si aún no reportas tu pago, hazlo cuanto antes: cada comprobante requiere confirmación manual antes de las 11:59 PM VET (idealmente con al menos ${recommendedHours} horas de anticipación) para evitar un recargo de ${fineDual} y una pausa temporal.`,
        });
      }
    }
  }

  // 3. Corte Semanal (Suspensión y Aplicación de Multas): Miércoles 23:59 VET y auditoría diaria 23:59 VET
  @Cron('59 23 * * *', { timeZone: CARACAS_TZ })
  async handleCommissionSuspensionAndFines() {
    this.logger.log(
      'Ejecutando corte de comisiones vencidas (Suspensión y Multas 23:59 VET)...',
    );

    const settings = await this.settingsRepository.findOne({ where: {} });
    if (settings && !settings.isEnabled) {
      this.logger.log(
        'Las comisiones están desactivadas globalmente. Se omite evaluación de suspensiones.',
      );
      return { suspendedStoresCount: 0, totalFinesApplied: 0 };
    }

    const rateContext = await this.getRateContext();
    const paymentMethodsSummary = await this.getPaymentMethodsSummary();
    const bufferHours = this.resolveBufferHours(settings);

    const overdueBillings = await this.billingRepository.find({
      where: {
        status: In([BillingStatus.PENDING, BillingStatus.OVERDUE]),
        gracePeriodEndDate: LessThanOrEqual(new Date()),
      },
      relations: ['store', 'store.owner', 'store.company', 'store.company.owner'],
    });

    let suspendedStoresCount = 0;
    let totalFinesApplied = 0;

    for (const billing of overdueBillings) {
      const store = billing.store;
      if (!store || store.isDeleted || store.isCommissionExempt) continue;
      const cutoffDate = billing.gracePeriodEndDate ?? billing.dueDate;
      if (
        await this.hasProtectedPendingPaymentReport(
          store.id,
          cutoffDate,
          bufferHours,
        )
      ) {
        continue;
      }

      const commissionAmount = parseFloat(billing.commissionAmount.toString());
      const paidAmount = parseFloat(billing.paidAmount?.toString() || '0');
      const unpaidBase = Math.max(
        0,
        Math.round((commissionAmount - paidAmount) * 100) / 100,
      );
      if (unpaidBase <= 0) {
        billing.status = BillingStatus.PAID;
        await this.billingRepository.save(billing);
        continue;
      }

      const previousFine = parseFloat(billing.fineAmount?.toString() || '0');
      const fine =
        previousFine > 0
          ? previousFine
          : this.calculateFineAmount(unpaidBase || commissionAmount, settings);
      const fineDelta = Math.max(
        0,
        Math.round((fine - previousFine) * 100) / 100,
      );

      billing.fineAmount = fine;
      billing.totalDue = Math.round((commissionAmount + fine) * 100) / 100;
      billing.status = BillingStatus.SUSPENDED;
      await this.billingRepository.save(billing);

      const totalDueRemaining = Math.max(
        0,
        Math.round((billing.totalDue - paidAmount) * 100) / 100,
      );

      store.status = StoreStatus.SUSPENDED;
      const currentDebt = parseFloat(
        store.accumulatedCommissionDebt?.toString() || '0',
      );
      store.accumulatedCommissionDebt =
        Math.round((currentDebt + fineDelta) * 100) / 100;
      await this.storeRepository.save(store);

      suspendedStoresCount++;
      totalFinesApplied =
        Math.round((totalFinesApplied + fineDelta) * 100) / 100;

      this.logger.warn(
        `Tienda ${store.name} suspendida en corte por comisiones impagas. Multa aplicada: $${fine}`,
      );

      const owner = this.resolveStoreOwner(store);
      const totalDual = formatDualPrice(totalDueRemaining, rateContext).combined;
      const fineDual = formatDualPrice(fine, rateContext).combined;

      if (owner?.email) {
        await this.mailService.sendStoreSuspendedForCommissions(
          owner.email,
          store.name,
          totalDueRemaining,
          fine,
          {
            baseCommission: unpaidBase,
            paymentMethodsSummary,
          },
        );
      }

      if (owner?.id) {
        await this.notificationService.create({
          userId: owner.id,
          storeId: store.id,
          type: NotificationType.STORE_SUSPENDED,
          targetId: store.id,
          channelType: 'COMMISSION_DEBT',
          suspensionReason: 'COMMISSION_DEBT',
          title: `Tienda suspendida por deuda · ${store.name}`,
          body: `Venció tu período de gracia (lunes a miércoles). Se aplicó multa de ${fineDual}. Total a pagar: ${totalDual}. Reporta el pago aquí para reactivarla automáticamente.`,
        });
      }
    }

    return { suspendedStoresCount, totalFinesApplied };
  }
}
