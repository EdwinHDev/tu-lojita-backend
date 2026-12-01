import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { CompanySubscription } from './entities/company-subscription.entity';
import {
  SubscriptionPayment,
  UnifiedCommissionAllocation,
} from './entities/subscription-payment.entity';
import { SubscriptionSettings } from './entities/subscription-settings.entity';
import { PlatformPaymentMethod } from 'src/commission/entities/platform-payment-method.entity';
import { StoreCommissionBilling } from 'src/commission/entities/store-commission-billing.entity';
import { CommissionPaymentReport } from 'src/commission/entities/commission-payment-report.entity';
import { BillingStatus, PaymentReportStatus } from 'src/commission/types';
import { Company } from 'src/company/entities/company.entity';
import { Store } from 'src/store/entities/store.entity';
import { StoreStatus } from 'src/store/types/status.enum';
import { resolvePostSuspensionStoreStatus } from 'src/store/utils/store-lifecycle.helper';
import { User } from 'src/user/entities/user.entity';
import { SubscriptionStatus, SubscriptionPaymentStatus } from './types';
import { MailService } from 'src/common/mail/mail.service';
import { NotificationService } from 'src/notification/notification.service';
import { getLocalDate } from 'src/common/utils/timezone.utils';

export interface CommissionBranchDebtBreakdown {
  storeId: string;
  storeName: string;
  branchName: string | null;
  billingId: string | null;
  billingStatus: string | null;
  isSuspendedByCommissions: boolean;
  commissionDebt: number;
  fineAmount: number;
  totalDue: number;
}

export interface SubscriptionPaymentBreakdown {
  membershipBaseFee: number;
  membershipLateFee: number;
  membershipTotalDue: number;
  commissionBranches: CommissionBranchDebtBreakdown[];
  combinedTotalDue: number;
}

@Injectable()
export class CompanySubscriptionService {
  private readonly logger = new Logger(CompanySubscriptionService.name);

  constructor(
    @InjectRepository(CompanySubscription)
    private readonly subscriptionRepository: Repository<CompanySubscription>,
    @InjectRepository(SubscriptionPayment)
    private readonly paymentRepository: Repository<SubscriptionPayment>,
    @InjectRepository(SubscriptionSettings)
    private readonly settingsRepository: Repository<SubscriptionSettings>,
    @InjectRepository(PlatformPaymentMethod)
    private readonly paymentMethodRepository: Repository<PlatformPaymentMethod>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
    private readonly mailService: MailService,
    @Optional()
    private readonly notificationService?: NotificationService,
    @Optional()
    @InjectRepository(StoreCommissionBilling)
    private readonly billingRepository?: Repository<StoreCommissionBilling>,
    @Optional()
    @InjectRepository(CommissionPaymentReport)
    private readonly commissionReportRepository?: Repository<CommissionPaymentReport>,
    @Optional()
    private readonly dataSource?: DataSource,
  ) {}

  private round2(val: number): number {
    return Math.round((Number(val) || 0) * 100) / 100;
  }

  private getWednesdayCutoffCaracas(now: Date, graceDays = 3): Date {
    const local = getLocalDate(now, 'America/Caracas');
    const localMidnightUtc = new Date(
      Date.UTC(local.year, local.month - 1, local.day, 3, 59, 59, 999),
    );
    localMidnightUtc.setUTCDate(localMidnightUtc.getUTCDate() + graceDays);
    return localMidnightUtc;
  }

  async getSettings(): Promise<SubscriptionSettings> {
    let settings = await this.settingsRepository.findOne({ where: {} });
    if (!settings) {
      settings = this.settingsRepository.create({
        monthlyFee: 20.0,
        gracePeriodDays: 3,
        lateFee: 5.0,
      });
      await this.settingsRepository.save(settings);
    }
    return settings;
  }

  async updateSettings(
    dto: Partial<SubscriptionSettings>,
  ): Promise<SubscriptionSettings> {
    const settings = await this.getSettings();
    Object.assign(settings, dto);
    return this.settingsRepository.save(settings);
  }

  async buildPaymentBreakdown(
    subscription: CompanySubscription,
    companyId?: string | null,
  ): Promise<SubscriptionPaymentBreakdown> {
    const settings = await this.getSettings();
    const membershipBaseFee = this.round2(
      parseFloat(subscription.monthlyFee?.toString() || '0') ||
        parseFloat(settings.monthlyFee?.toString() || '20') ||
        20,
    );
    const membershipLateFee = this.round2(
      parseFloat(subscription.accumulatedDebt?.toString() || '0'),
    );
    const membershipTotalDue = this.round2(
      membershipBaseFee + membershipLateFee,
    );

    const commissionBranches: CommissionBranchDebtBreakdown[] = [];

    const canIncludeCommissions =
      Boolean(companyId) &&
      (subscription.status === SubscriptionStatus.SUSPENDED ||
        subscription.status === SubscriptionStatus.PAYMENT_REQUIRED) &&
      typeof this.storeRepository?.find === 'function';

    if (canIncludeCommissions && companyId) {
      const stores = await this.storeRepository.find({
        where: {
          company: { id: companyId },
          isDeleted: false,
        },
        order: { createdAt: 'ASC' },
      });

      for (const store of stores || []) {
        const localDebt = this.round2(
          parseFloat(store.accumulatedCommissionDebt?.toString() || '0'),
        );

        let openBilling: StoreCommissionBilling | null = null;
        if (
          this.billingRepository &&
          typeof this.billingRepository.findOne === 'function'
        ) {
          openBilling = await this.billingRepository.findOne({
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
        }

        if (
          openBilling &&
          this.commissionReportRepository &&
          typeof this.commissionReportRepository.findOne === 'function'
        ) {
          const pendingReport = await this.commissionReportRepository.findOne({
            where: {
              billing: { id: openBilling.id },
              status: PaymentReportStatus.PENDING_REVIEW,
            },
          });
          if (pendingReport) {
            continue;
          }
        }

        const billingRemaining = openBilling
          ? Math.max(
              0,
              this.round2(
                parseFloat(openBilling.totalDue?.toString() || '0') -
                  parseFloat(openBilling.paidAmount?.toString() || '0'),
              ),
            )
          : 0;
        const fineAmount = openBilling
          ? this.round2(parseFloat(openBilling.fineAmount?.toString() || '0'))
          : 0;
        const totalDue = Math.max(localDebt, billingRemaining);
        if (totalDue <= 0) continue;

        const isSuspendedByCommissions =
          openBilling?.status === BillingStatus.SUSPENDED;

        commissionBranches.push({
          storeId: store.id,
          storeName: store.name,
          branchName: store.branchName || null,
          billingId: openBilling?.id || null,
          billingStatus: openBilling?.status || null,
          isSuspendedByCommissions,
          commissionDebt: localDebt,
          fineAmount,
          totalDue: this.round2(totalDue),
        });
      }
    }

    const commissionsSum = commissionBranches.reduce(
      (sum, b) => sum + b.totalDue,
      0,
    );

    return {
      membershipBaseFee,
      membershipLateFee,
      membershipTotalDue,
      commissionBranches,
      combinedTotalDue: this.round2(membershipTotalDue + commissionsSum),
    };
  }

  async getSubscriptionForUser(user: User): Promise<{
    subscription: CompanySubscription;
    hasActiveSubscription: boolean;
    requiresPayment: boolean;
    pendingVerification: boolean;
    isPaymentRejected: boolean;
    lastRejectionReason: string | null;
    paymentBreakdown: SubscriptionPaymentBreakdown;
    pendingPaymentBreakdown: {
      totalAmount: number;
      subscriptionAmount: number;
      commissionAllocations: UnifiedCommissionAllocation[];
    } | null;
  }> {
    let company: Company | null | undefined = user.company;
    if (!company) {
      company = await this.companyRepository.findOne({
        where: { owner: { id: user.id } },
      });
    }

    let subscription = await this.subscriptionRepository.findOne({
      where: [
        { owner: { id: user.id } },
        ...(company ? [{ company: { id: company.id } }] : []),
      ],
      relations: ['company', 'owner', 'payments', 'payments.paymentMethod'],
      order: { createdAt: 'DESC' },
    });

    if (!subscription) {
      const settings = await this.getSettings();
      subscription = this.subscriptionRepository.create({
        owner: user,
        company: company || null,
        monthlyFee: settings.monthlyFee,
        status: SubscriptionStatus.PAYMENT_REQUIRED,
      });
      subscription = await this.subscriptionRepository.save(subscription);
    } else if (
      company &&
      (!subscription.company || subscription.company.id !== company.id)
    ) {
      subscription.company = company;
      await this.subscriptionRepository.save(subscription);
    }

    const hasActiveSubscription =
      subscription.status === SubscriptionStatus.ACTIVE ||
      subscription.status === SubscriptionStatus.GRACE_PERIOD;

    const requiresPayment =
      subscription.status === SubscriptionStatus.PAYMENT_REQUIRED ||
      subscription.status === SubscriptionStatus.SUSPENDED;

    const pendingVerification =
      subscription.status === SubscriptionStatus.PENDING_VERIFICATION;

    const sortedPayments = (subscription.payments || [])
      .slice()
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    const latestPayment = sortedPayments[0];

    const isPaymentRejected =
      (subscription.status === SubscriptionStatus.PAYMENT_REQUIRED ||
        subscription.status === SubscriptionStatus.SUSPENDED) &&
      latestPayment?.status === SubscriptionPaymentStatus.REJECTED;

    const lastRejectionReason = isPaymentRejected
      ? latestPayment.rejectionReason ||
        'El comprobante o los datos suministrados no concuerdan con los registros bancarios.'
      : null;

    const resolvedCompanyId = subscription.company?.id || company?.id || null;
    const paymentBreakdown = await this.buildPaymentBreakdown(
      subscription,
      resolvedCompanyId,
    );

    const pendingPaymentBreakdown =
      pendingVerification &&
      latestPayment?.status === SubscriptionPaymentStatus.PENDING_VERIFICATION
        ? {
            totalAmount: this.round2(
              parseFloat(latestPayment.amount?.toString() || '0'),
            ),
            subscriptionAmount: this.round2(
              parseFloat(
                (
                  latestPayment.subscriptionBreakdownAmount ??
                  latestPayment.amount
                )?.toString() || '0',
              ),
            ),
            commissionAllocations: Array.isArray(
              latestPayment.commissionAllocations,
            )
              ? latestPayment.commissionAllocations
              : [],
          }
        : null;

    return {
      subscription,
      hasActiveSubscription,
      requiresPayment,
      pendingVerification,
      isPaymentRejected,
      lastRejectionReason,
      paymentBreakdown,
      pendingPaymentBreakdown,
    };
  }

  async reportPayment(
    user: User,
    dto: {
      amount: number;
      paymentMethodId: string;
      referenceNumber: string;
      receiptImageUrl: string;
      selectedCommissionStoreIds?: string[];
    },
  ) {
    const referenceNumber = String(dto?.referenceNumber || '').trim();
    if (referenceNumber.length < 4) {
      throw new BadRequestException(
        'El número de referencia bancaria debe tener al menos 4 caracteres',
      );
    }

    const receiptImageUrl = String(dto?.receiptImageUrl || '').trim();
    if (!receiptImageUrl) {
      throw new BadRequestException(
        'Debes adjuntar la imagen del comprobante bancario',
      );
    }

    const duplicateSubRef = await this.paymentRepository.findOne({
      where: {
        referenceNumber,
        status: In([
          SubscriptionPaymentStatus.PENDING_VERIFICATION,
          SubscriptionPaymentStatus.APPROVED,
        ]),
      },
    });
    if (duplicateSubRef) {
      throw new BadRequestException(
        'Este número de referencia ya fue registrado en otro pago de membresía.',
      );
    }

    if (
      this.commissionReportRepository &&
      typeof this.commissionReportRepository.findOne === 'function'
    ) {
      const duplicateCommRef = await this.commissionReportRepository.findOne({
        where: {
          referenceNumber,
          status: In([
            PaymentReportStatus.PENDING_REVIEW,
            PaymentReportStatus.APPROVED,
          ]),
        },
      });
      if (duplicateCommRef) {
        throw new BadRequestException(
          'Este número de referencia ya fue registrado en otro reporte de comisiones.',
        );
      }
    }

    const { subscription, paymentBreakdown } =
      await this.getSubscriptionForUser(user);

    if (!subscription.company) {
      const company =
        user.company ||
        (await this.companyRepository.findOne({
          where: { owner: { id: user.id } },
        }));
      if (company) {
        subscription.company = company;
        await this.subscriptionRepository.save(subscription);
      }
    }

    const paymentMethod = await this.paymentMethodRepository.findOne({
      where: { id: dto.paymentMethodId },
    });
    if (!paymentMethod) {
      throw new NotFoundException(
        'Método de pago de la plataforma no encontrado',
      );
    }

    const selectedSet = new Set(
      Array.isArray(dto.selectedCommissionStoreIds)
        ? dto.selectedCommissionStoreIds.map((id) => String(id))
        : [],
    );

    const selectedBranches = paymentBreakdown.commissionBranches.filter((b) =>
      selectedSet.has(b.storeId),
    );

    const expectedTotal = this.round2(
      paymentBreakdown.membershipTotalDue +
        selectedBranches.reduce((sum, b) => sum + b.totalDue, 0),
    );
    const providedAmount = this.round2(Number(dto.amount));

    if (
      !Number.isFinite(providedAmount) ||
      Math.abs(providedAmount - expectedTotal) > 0.02
    ) {
      throw new BadRequestException(
        `El monto reportado ($${providedAmount.toFixed(2)}) no coincide con el total calculado ($${expectedTotal.toFixed(2)} USD).`,
      );
    }

    const unifiedPaymentGroupId =
      selectedBranches.length > 0 ? crypto.randomUUID() : null;
    const commissionAllocations: UnifiedCommissionAllocation[] =
      selectedBranches.map((b) => ({
        storeId: b.storeId,
        storeName: b.storeName,
        branchName: b.branchName,
        billingId: b.billingId,
        amount: b.totalDue,
      }));

    const executeReport = async (manager?: any) => {
      const payRepo = manager
        ? manager.getRepository(SubscriptionPayment)
        : this.paymentRepository;
      const subRepo = manager
        ? manager.getRepository(CompanySubscription)
        : this.subscriptionRepository;
      const billRepo = manager
        ? manager.getRepository(StoreCommissionBilling)
        : this.billingRepository;
      const commReportRepo = manager
        ? manager.getRepository(CommissionPaymentReport)
        : this.commissionReportRepository;
      const storeRepo = manager
        ? manager.getRepository(Store)
        : this.storeRepository;

      const payment = payRepo.create({
        subscription,
        subscriptionId: subscription.id,
        amount: expectedTotal,
        paymentMethod,
        paymentMethodId: paymentMethod.id,
        referenceNumber,
        receiptImageUrl,
        status: SubscriptionPaymentStatus.PENDING_VERIFICATION,
        unifiedPaymentGroupId,
        subscriptionBreakdownAmount: paymentBreakdown.membershipTotalDue,
        commissionAllocations:
          commissionAllocations.length > 0 ? commissionAllocations : null,
      });
      const savedPayment = await payRepo.save(payment);

      if (selectedBranches.length > 0 && billRepo && commReportRepo) {
        const now = new Date();
        for (const branch of selectedBranches) {
          let billing: StoreCommissionBilling | null = null;
          if (branch.billingId) {
            billing = await billRepo.findOne({
              where: { id: branch.billingId, store: { id: branch.storeId } },
              relations: ['store'],
            });
          }
          if (!billing) {
            const storeEntity = await storeRepo.findOne({
              where: { id: branch.storeId },
            });
            if (!storeEntity) continue;
            const dueDate = this.getWednesdayCutoffCaracas(now, 3);
            const createdBilling = billRepo.create({
              store: storeEntity,
              periodStartDate: now,
              periodEndDate: now,
              totalSalesAmount: 0,
              commissionAmount: branch.totalDue,
              fineAmount: 0,
              totalDue: branch.totalDue,
              paidAmount: 0,
              dueDate,
              gracePeriodEndDate: dueDate,
              status: BillingStatus.PENDING,
              associatedOrderIds: [],
            });
            billing = await billRepo.save(createdBilling);
          }

          if (!billing) continue;

          const commReport = commReportRepo.create({
            billing,
            amount: branch.totalDue,
            paymentMethod,
            referenceNumber,
            receiptImageUrl,
            status: PaymentReportStatus.PENDING_REVIEW,
            unifiedPaymentGroupId,
          });
          await commReportRepo.save(commReport);

          billing.status = BillingStatus.PAYMENT_REPORTED;
          await billRepo.save(billing);
        }
      }

      subscription.status = SubscriptionStatus.PENDING_VERIFICATION;
      await subRepo.update(subscription.id, {
        status: SubscriptionStatus.PENDING_VERIFICATION,
      });

      return savedPayment;
    };

    const savedPayment =
      typeof this.dataSource?.transaction === 'function'
        ? await this.dataSource.transaction(executeReport)
        : await executeReport();

    const compName = subscription.company?.name || 'Comercio';
    const compId = subscription.company?.id || '';
    this.notificationService?.notifyAdminActionRequired({
      type: 'SUBSCRIPTION_PAYMENT_PENDING',
      title:
        selectedBranches.length > 0
          ? 'Validación de pago unificado (Membresía + Comisiones)'
          : 'Validación de pago de membresía',
      message: `La empresa "${compName}" reportó pago por $${expectedTotal.toFixed(2)} USD`,
      entityId: compId,
      link: '/subscriptions',
      metadata: {
        paymentId: savedPayment.id,
        referenceNumber,
        companyId: compId,
        amount: expectedTotal,
        unifiedPaymentGroupId,
        commissionAllocations,
      },
    });

    this.notificationService?.notifyAdminBadgesChanged();

    const userName = `${user.firstName}${user.lastName ? ' ' + user.lastName : ''}`;
    await this.mailService.sendSubscriptionReceiptReceived(
      user.email,
      userName,
    );

    return savedPayment;
  }

  // ----------------------------------------------------
  // RUTAS ADMINISTRATIVAS (ADMIN)
  // ----------------------------------------------------
  async getAllSubscriptions() {
    return this.subscriptionRepository.find({
      relations: ['company', 'owner', 'payments'],
      order: { createdAt: 'DESC' },
    });
  }

  async getPendingPayments() {
    return this.paymentRepository.find({
      where: { status: SubscriptionPaymentStatus.PENDING_VERIFICATION },
      relations: [
        'subscription',
        'subscription.company',
        'subscription.owner',
        'paymentMethod',
      ],
      order: { createdAt: 'ASC' },
    });
  }

  async reviewPayment(
    paymentId: string,
    action: { status: SubscriptionPaymentStatus; rejectionReason?: string },
    reviewer: User,
  ) {
    const payment = await this.paymentRepository.findOne({
      where: { id: paymentId },
      relations: ['subscription', 'subscription.owner', 'subscription.company'],
    });
    if (!payment)
      throw new NotFoundException('Comprobante de pago no encontrado');

    if (!payment.subscription) {
      let recoveredSub: CompanySubscription | null = null;
      if (payment.subscriptionId) {
        recoveredSub = await this.subscriptionRepository.findOne({
          where: { id: payment.subscriptionId },
          relations: ['owner', 'company'],
        });
      }
      if (!recoveredSub) {
        recoveredSub = await this.subscriptionRepository.findOne({
          where: { status: SubscriptionStatus.PENDING_VERIFICATION },
          relations: ['owner', 'company'],
          order: { updatedAt: 'DESC' },
        });
      }

      if (recoveredSub) {
        payment.subscription = recoveredSub;
        payment.subscriptionId = recoveredSub.id;
        await this.paymentRepository.update(payment.id, {
          subscriptionId: recoveredSub.id,
        });
      } else {
        throw new BadRequestException(
          'El comprobante de pago no tiene una suscripción empresarial asociada.',
        );
      }
    }

    const subscription = payment.subscription;
    const now = new Date();
    const companyId = subscription.company?.id || null;

    const runReviewTx = async (manager?: any) => {
      const payRepo = manager
        ? manager.getRepository(SubscriptionPayment)
        : this.paymentRepository;
      const subRepo = manager
        ? manager.getRepository(CompanySubscription)
        : this.subscriptionRepository;
      const storeRepo = manager
        ? manager.getRepository(Store)
        : this.storeRepository;
      const commReportRepo = manager
        ? manager.getRepository(CommissionPaymentReport)
        : this.commissionReportRepository;
      const billRepo = manager
        ? manager.getRepository(StoreCommissionBilling)
        : this.billingRepository;

      payment.status = action.status;
      payment.rejectionReason = action.rejectionReason || null;
      payment.reviewedBy = reviewer;
      payment.reviewedAt = now;
      await payRepo.save(payment);

      if (action.status === SubscriptionPaymentStatus.APPROVED) {
        const periodEnd = new Date(now);
        periodEnd.setDate(periodEnd.getDate() + 30);

        const graceEnd = new Date(periodEnd);
        graceEnd.setDate(graceEnd.getDate() + 3);

        await subRepo.update(subscription.id, {
          status: SubscriptionStatus.ACTIVE,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          gracePeriodEnd: graceEnd,
          accumulatedDebt: 0,
          nextBillingDate: periodEnd,
          suspendedAt: null,
          postSuspensionEmailsSent: 0,
          lastPostSuspensionReminderAt: null,
          postSuspensionRemindersStoppedAt: null,
          lastPreExpirationReminderKey: null,
        });

        // Aprobar reportes de comisiones vinculados en el mismo pago unificado
        if (payment.unifiedPaymentGroupId && commReportRepo && billRepo) {
          const linkedReports = await commReportRepo.find({
            where: {
              unifiedPaymentGroupId: payment.unifiedPaymentGroupId,
              status: PaymentReportStatus.PENDING_REVIEW,
            },
            relations: ['billing', 'billing.store'],
          });

          for (const commReport of linkedReports || []) {
            commReport.status = PaymentReportStatus.APPROVED;
            commReport.rejectionReason = null;
            commReport.reviewedBy = reviewer;
            commReport.reviewedAt = now;
            await commReportRepo.save(commReport);

            const billing = commReport.billing;
            const branchStore = billing?.store;
            if (billing && branchStore) {
              const reportAmountUsd = this.round2(
                parseFloat(commReport.amount?.toString() || '0'),
              );
              billing.paidAmount = this.round2(
                parseFloat(billing.paidAmount?.toString() || '0') +
                  reportAmountUsd,
              );
              if (
                billing.paidAmount >=
                parseFloat(billing.totalDue?.toString() || '0')
              ) {
                billing.status = BillingStatus.PAID;
              }
              await billRepo.save(billing);

              const currentDebt = this.round2(
                parseFloat(
                  branchStore.accumulatedCommissionDebt?.toString() || '0',
                ),
              );
              branchStore.accumulatedCommissionDebt = Math.max(
                0,
                this.round2(currentDebt - reportAmountUsd),
              );
              await storeRepo.save(branchStore);
            }
          }
        }

        // Reanudar cuentas regresivas pausadas y restaurar SOLO tiendas elegibles
        if (companyId && typeof storeRepo.find === 'function') {
          const companyStores = await storeRepo.find({
            where: {
              company: { id: companyId },
              isDeleted: false,
            },
          });

          for (const store of companyStores || []) {
            if (store.deletionScheduledAt && store.deletionPausedAt) {
              const remainingMs = Math.max(
                0,
                new Date(store.deletionScheduledAt).getTime() -
                  new Date(store.deletionPausedAt).getTime(),
              );
              store.deletionScheduledAt = new Date(now.getTime() + remainingMs);
              store.deletionPausedAt = null;
              store.status = StoreStatus.INACTIVE;
              await storeRepo.save(store);
              continue;
            }

            if (store.status === StoreStatus.SUSPENDED) {
              const resolverSource =
                manager || (this.storeRepository?.manager as any);
              store.status = await resolvePostSuspensionStoreStatus(
                resolverSource,
                store,
                { companyId },
              );
              await storeRepo.save(store);
            }
          }
        }

        return { periodEnd };
      } else {
        // Rechazo atómico de reportes vinculados si era pago unificado
        if (payment.unifiedPaymentGroupId && commReportRepo && billRepo) {
          const linkedReports = await commReportRepo.find({
            where: {
              unifiedPaymentGroupId: payment.unifiedPaymentGroupId,
              status: PaymentReportStatus.PENDING_REVIEW,
            },
            relations: ['billing', 'billing.store'],
          });

          for (const commReport of linkedReports || []) {
            commReport.status = PaymentReportStatus.REJECTED;
            commReport.rejectionReason = action.rejectionReason || null;
            commReport.reviewedBy = reviewer;
            commReport.reviewedAt = now;
            await commReportRepo.save(commReport);

            const billing = commReport.billing;
            if (billing) {
              const graceEnd = billing.gracePeriodEndDate || billing.dueDate;
              const isCutoffExpired = Boolean(
                graceEnd && new Date(graceEnd) <= now,
              );
              if (
                isCutoffExpired ||
                parseFloat(billing.fineAmount?.toString() || '0') > 0
              ) {
                billing.status = BillingStatus.SUSPENDED;
              } else {
                billing.status = BillingStatus.PENDING;
              }
              await billRepo.save(billing);
            }
          }
        }

        const wasSuspendedBefore =
          subscription.suspendedAt != null ||
          parseFloat(subscription.accumulatedDebt?.toString() || '0') > 0;
        subscription.status = wasSuspendedBefore
          ? SubscriptionStatus.SUSPENDED
          : SubscriptionStatus.PAYMENT_REQUIRED;
        await subRepo.save(subscription);
        return { periodEnd: null };
      }
    };

    const txRes =
      typeof this.dataSource?.transaction === 'function'
        ? await this.dataSource.transaction(runReviewTx)
        : await runReviewTx();

    const owner =
      subscription.owner ||
      (companyId
        ? (
            await this.companyRepository.findOne({
              where: { id: companyId },
              relations: ['owner'],
            })
          )?.owner
        : null);

    if (action.status === SubscriptionPaymentStatus.APPROVED) {
      if (owner?.email && txRes.periodEnd) {
        const userName = `${owner.firstName || 'Comercio'}${owner.lastName ? ' ' + owner.lastName : ''}`;
        await this.mailService.sendSubscriptionActivated(
          owner.email,
          userName,
          txRes.periodEnd,
        );
      }
    } else {
      if (owner?.email) {
        const userName = `${owner.firstName || 'Comercio'}${owner.lastName ? ' ' + owner.lastName : ''}`;
        await this.mailService.sendSubscriptionRejected(
          owner.email,
          userName,
          action.rejectionReason ||
            'El comprobante o los datos suministrados no concuerdan con los registros bancarios.',
        );
      }

      this.logger.log(
        `Subscription payment ${payment.id} rejected. Company ${companyId} retained in ${subscription.status} state.`,
      );
    }

    this.notificationService?.notifyAdminBadgesChanged();

    return payment;
  }

  async resetTestData() {
    await this.paymentRepository.createQueryBuilder().delete().execute();

    await this.subscriptionRepository
      .createQueryBuilder()
      .update(CompanySubscription)
      .set({
        status: SubscriptionStatus.PAYMENT_REQUIRED,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        gracePeriodEnd: null,
        nextBillingDate: null,
        accumulatedDebt: 0,
        suspendedAt: null,
        postSuspensionEmailsSent: 0,
        lastPostSuspensionReminderAt: null,
        postSuspensionRemindersStoppedAt: null,
        lastPreExpirationReminderKey: null,
      })
      .execute();

    this.logger.log(
      'Reset test data: All subscription payments deleted and subscriptions set to PAYMENT_REQUIRED',
    );
    return {
      success: true,
      message:
        'Todos los pagos de suscripción han sido eliminados y las suscripciones restablecidas a PAGO REQUERIDO.',
    };
  }

  async getSubscriptionMetrics() {
    const activeCount = await this.subscriptionRepository.count({
      where: { status: SubscriptionStatus.ACTIVE },
    });
    const pendingCount = await this.subscriptionRepository.count({
      where: { status: SubscriptionStatus.PENDING_VERIFICATION },
    });
    const suspendedCount = await this.subscriptionRepository.count({
      where: { status: SubscriptionStatus.SUSPENDED },
    });

    const settings = await this.getSettings();
    const fee = parseFloat(settings.monthlyFee.toString());
    const mrr = activeCount * fee;

    return {
      activeCount,
      pendingCount,
      suspendedCount,
      monthlyFee: fee,
      mrr,
      projection6Months: mrr * 6,
      projection12Months: mrr * 12,
    };
  }
}
