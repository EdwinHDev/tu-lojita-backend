import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  LessThanOrEqual,
  IsNull,
  Not,
  MoreThan,
  In,
} from 'typeorm';
import { CompanySubscription } from '../entities/company-subscription.entity';
import { SubscriptionSettings } from '../entities/subscription-settings.entity';
import { Store } from 'src/store/entities/store.entity';
import { StoreStatus } from 'src/store/types/status.enum';
import { SubscriptionStatus } from '../types';
import { MailService } from 'src/common/mail/mail.service';
import { NotificationService } from 'src/notification/notification.service';
import { NotificationType } from 'src/notification/entities/notification.entity';
import { StoreCommissionBilling } from 'src/commission/entities/store-commission-billing.entity';
import { BillingStatus } from 'src/commission/types';
import { getLocalDate } from 'src/common/utils/timezone.utils';

const CARACAS_TZ = 'America/Caracas';
const MS_PER_DAY = 86_400_000;
const POST_SUSPENSION_MAX_DAYS = 30;
const POST_SUSPENSION_MAX_EMAILS = 4;
const POST_SUSPENSION_INTERVAL_DAYS = 7;

@Injectable()
export class SubscriptionCron {
  private readonly logger = new Logger(SubscriptionCron.name);

  constructor(
    @InjectRepository(CompanySubscription)
    private readonly subscriptionRepository: Repository<CompanySubscription>,
    @InjectRepository(SubscriptionSettings)
    private readonly settingsRepository: Repository<SubscriptionSettings>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
    private readonly mailService: MailService,
    @Optional()
    private readonly notificationService?: NotificationService,
    @Optional()
    @InjectRepository(StoreCommissionBilling)
    private readonly billingRepository?: Repository<StoreCommissionBilling>,
  ) {}

  private getCaracasDateKey(date: Date): string {
    const { year, month, day } = getLocalDate(date, CARACAS_TZ);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  private getCaracasDayDiff(targetDate: Date, baseDate: Date): number {
    const t = getLocalDate(targetDate, CARACAS_TZ);
    const b = getLocalDate(baseDate, CARACAS_TZ);
    const targetUtc = Date.UTC(t.year, t.month - 1, t.day);
    const baseUtc = Date.UTC(b.year, b.month - 1, b.day);
    return Math.round((targetUtc - baseUtc) / MS_PER_DAY);
  }

  private async loadCompanyCommissionBreakdown(companyId?: string | null): Promise<
    Array<{
      storeId: string;
      storeName: string;
      branchName?: string | null;
      totalDue: number;
    }>
  > {
    if (!companyId || typeof this.storeRepository?.find !== 'function') {
      return [];
    }

    const stores = await this.storeRepository.find({
      where: {
        company: { id: companyId },
        isDeleted: false,
      },
    });

    const result: Array<{
      storeId: string;
      storeName: string;
      branchName?: string | null;
      totalDue: number;
    }> = [];

    for (const store of stores || []) {
      const localDebt =
        parseFloat(store.accumulatedCommissionDebt?.toString() || '0') || 0;
      let totalDue = localDebt;

      if (this.billingRepository && typeof this.billingRepository.findOne === 'function') {
        const openBilling = await this.billingRepository.findOne({
          where: {
            store: { id: store.id },
            status: In([
              BillingStatus.PENDING,
              BillingStatus.OVERDUE,
              BillingStatus.SUSPENDED,
            ]),
          },
          order: { createdAt: 'DESC' },
        });
        if (openBilling) {
          const billingRemaining = Math.max(
            0,
            Math.round(
              (parseFloat(openBilling.totalDue?.toString() || '0') -
                parseFloat(openBilling.paidAmount?.toString() || '0')) *
                100,
            ) / 100,
          );
          if (billingRemaining > totalDue) {
            totalDue = billingRemaining;
          }
        }
      }

      if (totalDue > 0) {
        result.push({
          storeId: store.id,
          storeName: store.name,
          branchName: store.branchName,
          totalDue: Math.round(totalDue * 100) / 100,
        });
      }
    }

    return result;
  }

  @Cron('0 0 * * *', { timeZone: CARACAS_TZ })
  async handleDailySubscriptionChecks() {
    this.logger.log(
      'Ejecutando revisión diaria de suscripciones B2B (00:00 VET)...',
    );

    const now = new Date();
    const todayKey = this.getCaracasDateKey(now);
    const settings = await this.settingsRepository.findOne({ where: {} });
    const lateFee = parseFloat(settings?.lateFee?.toString() || '5.00');
    const defaultMonthlyFee = parseFloat(
      settings?.monthlyFee?.toString() || '20.00',
    );

    // 0. Recordatorios previos al vencimiento (3 días y 1 día antes) para suscripciones ACTIVE
    const activeSubscriptions = await this.subscriptionRepository.find({
      where: {
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: MoreThan(now),
      },
      relations: ['owner', 'company'],
    });

    for (const sub of activeSubscriptions || []) {
      if (!sub.currentPeriodEnd) continue;
      const daysRemaining = this.getCaracasDayDiff(sub.currentPeriodEnd, now);
      if (daysRemaining !== 3 && daysRemaining !== 1) continue;

      const periodEndKey = this.getCaracasDateKey(new Date(sub.currentPeriodEnd));
      const reminderKey = `pre:${daysRemaining}d:${periodEndKey}`;
      if (sub.lastPreExpirationReminderKey === reminderKey) continue;

      sub.lastPreExpirationReminderKey = reminderKey;
      await this.subscriptionRepository.save(sub);

      const fee =
        parseFloat(sub.monthlyFee?.toString() || '0') || defaultMonthlyFee;
      const userName = sub.owner
        ? `${sub.owner.firstName || 'Comercio'}`.trim()
        : 'Comercio';

      if (sub.owner?.email) {
        await this.mailService.sendSubscriptionPreExpirationReminder({
          email: sub.owner.email,
          userName,
          daysRemaining,
          expirationDate: new Date(sub.currentPeriodEnd),
          monthlyFee: fee,
        });
      }

      if (sub.owner?.id && this.notificationService) {
        await this.notificationService.create({
          userId: sub.owner.id,
          type: NotificationType.GENERAL,
          targetId: sub.id,
          channelType: 'SUBSCRIPTION_REMINDER',
          title:
            daysRemaining <= 1
              ? 'Tu membresía vence mañana'
              : `Tu membresía vence en ${daysRemaining} días`,
          body: `Renueva tu membresía empresarial ($${fee.toFixed(2)} USD) a tiempo para evitar recargos o interrupciones en tus tiendas.`,
        });
      }
    }

    // 1. Suscripciones que han vencido pero aún están en período de gracia
    const activeExpired = await this.subscriptionRepository.find({
      where: {
        status: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: LessThanOrEqual(now),
      },
      relations: ['owner', 'company'],
    });

    for (const sub of activeExpired || []) {
      sub.status = SubscriptionStatus.GRACE_PERIOD;
      sub.lastPreExpirationReminderKey = `grace:${todayKey}`;
      await this.subscriptionRepository.save(sub);
      this.logger.log(
        `Suscripción de ${sub.owner?.email} pasó a período de gracia.`,
      );

      const graceEnd =
        sub.gracePeriodEnd || new Date(now.getTime() + 3 * MS_PER_DAY);
      if (sub.owner?.email) {
        await this.mailService.sendSubscriptionGracePeriodNotice(
          sub.owner.email,
          sub.owner.firstName,
          graceEnd,
        );
      }

      if (sub.owner?.id && this.notificationService) {
        await this.notificationService.create({
          userId: sub.owner.id,
          type: NotificationType.GENERAL,
          targetId: sub.id,
          channelType: 'SUBSCRIPTION_REMINDER',
          title: 'Membresía en período de gracia',
          body: 'Tu membresía mensual venció. Tienes un período de gracia de 3 días antes de la suspensión y aplicación de recargo.',
        });
      }
    }

    // 1b. Recordatorio diario mientras está en período de gracia vigente (sin duplicar hoy)
    const activeGraceSubs = await this.subscriptionRepository.find({
      where: {
        status: SubscriptionStatus.GRACE_PERIOD,
        gracePeriodEnd: MoreThan(now),
      },
      relations: ['owner', 'company'],
    });

    for (const sub of activeGraceSubs || []) {
      const graceKey = `grace:${todayKey}`;
      if (sub.lastPreExpirationReminderKey === graceKey) continue;
      sub.lastPreExpirationReminderKey = graceKey;
      await this.subscriptionRepository.save(sub);

      if (sub.owner?.email && sub.gracePeriodEnd) {
        await this.mailService.sendSubscriptionGracePeriodNotice(
          sub.owner.email,
          sub.owner.firstName,
          sub.gracePeriodEnd,
        );
      }

      if (sub.owner?.id && this.notificationService) {
        await this.notificationService.create({
          userId: sub.owner.id,
          type: NotificationType.GENERAL,
          targetId: sub.id,
          channelType: 'SUBSCRIPTION_REMINDER',
          title: 'Recuerda renovar tu membresía',
          body: 'Tu membresía sigue en período de gracia. Regulariza tu pago para evitar la suspensión de tus sucursales.',
        });
      }
    }

    // 2. Suscripciones cuyo período de gracia ha expirado -> Suspensión, recargo por mora y pausa de bajas programadas
    const graceExpired = await this.subscriptionRepository.find({
      where: {
        status: SubscriptionStatus.GRACE_PERIOD,
        gracePeriodEnd: LessThanOrEqual(now),
      },
      relations: ['owner', 'company'],
    });

    for (const sub of graceExpired || []) {
      sub.status = SubscriptionStatus.SUSPENDED;
      sub.accumulatedDebt =
        parseFloat(sub.accumulatedDebt?.toString() || '0') + lateFee;
      sub.suspendedAt = now;
      sub.postSuspensionEmailsSent = 0;
      sub.lastPostSuspensionReminderAt = null;
      sub.postSuspensionRemindersStoppedAt = null;
      await this.subscriptionRepository.save(sub);

      // Suspender ÚNICAMENTE tiendas activas no eliminadas y sin baja programada;
      // pausar la cuenta regresiva en tiendas con baja programada; nunca tocar INACTIVE ni CLOSED.
      if (sub.company?.id) {
        await this.storeRepository.update(
          {
            company: { id: sub.company.id },
            status: StoreStatus.ACTIVE,
            isDeleted: false,
            deletionScheduledAt: IsNull(),
          },
          { status: StoreStatus.SUSPENDED },
        );

        await this.storeRepository.update(
          {
            company: { id: sub.company.id },
            isDeleted: false,
            deletionScheduledAt: Not(IsNull()),
            deletionPausedAt: IsNull(),
          },
          { deletionPausedAt: now },
        );
      }

      this.logger.warn(
        `Suscripción de ${sub.owner?.email} suspendida por vencimiento de gracia. Recargo aplicado: $${lateFee}`,
      );

      const commissionBranches = await this.loadCompanyCommissionBreakdown(
        sub.company?.id,
      );
      const membershipFee =
        parseFloat(sub.monthlyFee?.toString() || '0') || defaultMonthlyFee;

      if (sub.owner?.email) {
        await this.mailService.sendSubscriptionSuspendedNotice(
          sub.owner.email,
          sub.owner.firstName,
          lateFee,
          {
            membershipFee,
            commissionBranches,
          },
        );
      }

      // Último aviso en app el día exacto de la suspensión
      if (sub.owner?.id && this.notificationService) {
        await this.notificationService.create({
          userId: sub.owner.id,
          type: NotificationType.GENERAL,
          targetId: sub.id,
          channelType: 'SUBSCRIPTION_REMINDER',
          title: 'Membresía suspendida por mora',
          body: `Tu cuenta empresarial fue suspendida con un recargo de $${lateFee.toFixed(2)} USD. Ingresa para revisar el desglose y regularizar tu pago.`,
        });
      }
    }

    // 3. Recordatorios post-suspensión: SOLO por correo, 1 vez por semana durante máximo 1 mes (4 correos)
    const suspendedForEmails = await this.subscriptionRepository.find({
      where: {
        status: SubscriptionStatus.SUSPENDED,
        postSuspensionRemindersStoppedAt: IsNull(),
        suspendedAt: Not(IsNull()),
      },
      relations: ['owner', 'company'],
    });

    for (const sub of suspendedForEmails || []) {
      if (!sub.suspendedAt) continue;

      const elapsedMs = now.getTime() - new Date(sub.suspendedAt).getTime();
      const sentCount = sub.postSuspensionEmailsSent || 0;

      // Corte duro: después de 30 días o 4 correos semanales, detener definitivamente
      if (
        elapsedMs > POST_SUSPENSION_MAX_DAYS * MS_PER_DAY ||
        sentCount >= POST_SUSPENSION_MAX_EMAILS
      ) {
        sub.postSuspensionRemindersStoppedAt = now;
        await this.subscriptionRepository.save(sub);
        continue;
      }

      const lastAnchor = sub.lastPostSuspensionReminderAt || sub.suspendedAt;
      const sinceLastMs = now.getTime() - new Date(lastAnchor).getTime();
      if (sinceLastMs < POST_SUSPENSION_INTERVAL_DAYS * MS_PER_DAY) {
        continue;
      }

      const nextCount = sentCount + 1;
      sub.postSuspensionEmailsSent = nextCount;
      sub.lastPostSuspensionReminderAt = now;
      if (nextCount >= POST_SUSPENSION_MAX_EMAILS) {
        sub.postSuspensionRemindersStoppedAt = now;
      }
      await this.subscriptionRepository.save(sub);

      if (sub.owner?.email) {
        const membershipFee =
          parseFloat(sub.monthlyFee?.toString() || '0') || defaultMonthlyFee;
        const membershipLateFee =
          parseFloat(sub.accumulatedDebt?.toString() || '0') || 0;
        const commissionBranches = await this.loadCompanyCommissionBreakdown(
          sub.company?.id,
        );

        await this.mailService.sendSubscriptionPostSuspensionWeeklyReminder({
          email: sub.owner.email,
          userName: sub.owner.firstName || 'Comercio',
          weekNumber: nextCount,
          maxWeeks: POST_SUSPENSION_MAX_EMAILS,
          membershipFee,
          membershipLateFee,
          commissionBranches,
        });
      }
    }
  }
}
