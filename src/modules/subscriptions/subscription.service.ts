import crypto from 'node:crypto';
import type { PaymentProvider, SubscriptionPlan } from '@prisma/client';
import {
  activePlansCache,
  invalidateActivePlansCache,
  invalidateTenantCache
} from '../../config/cache.js';
import { env } from '../../config/env.js';
import { invalidateTenantPlanCache } from '../../middlewares/tenantGuard.js';
import { AppError } from '../../utils/appError.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { subscriptionRepository } from './subscription.repository.js';
import type {
  CreateCheckoutInput,
  CreatePlanInput,
  UpdatePlanInput
} from './subscription.validation.js';

const ACTIVE_PLANS_CACHE_KEY = 'active_plans';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatInrFromPaise(paise: bigint): string {
  const wholeRupees = (paise / 100n).toString();
  const formatted = wholeRupees.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `₹${formatted}`;
}

function invalidateTenantActivationCaches(tenantId: string): void {
  invalidateTenantCache(tenantId);
  invalidateTenantPlanCache(tenantId);
  invalidateDashboardSummaryCache(tenantId);
}

function isDemoCheckoutEnabled(): boolean {
  return env.DEMO_MODE === 'true' && env.NODE_ENV !== 'production';
}

export class SubscriptionService {
  async listAllPlansAdmin() {
    return subscriptionRepository.listAllPlans();
  }

  async createPlanAdmin(adminProfileId: string, input: CreatePlanInput) {
    const existing = await subscriptionRepository.findPlanByCode(input.code);
    if (existing) {
      throw AppError.conflict('Subscription plan code already exists', 'PLAN_CODE_EXISTS');
    }

    const plan = await subscriptionRepository.createPlanAtomic(adminProfileId, input);
    invalidateActivePlansCache();
    return plan;
  }

  async updatePlanAdmin(
    adminProfileId: string,
    planId: string,
    input: UpdatePlanInput
  ) {
    const updated = await subscriptionRepository.updatePlanAtomic(
      adminProfileId,
      planId,
      input
    );
    if (!updated) {
      throw AppError.notFound('Subscription plan not found', 'PLAN_NOT_FOUND');
    }

    invalidateActivePlansCache();
    return updated;
  }

  async deletePlanAdmin(adminProfileId: string, planId: string) {
    const result = await subscriptionRepository.deleteOrDisablePlanAtomic(
      adminProfileId,
      planId
    );
    if (!result) {
      throw AppError.notFound('Subscription plan not found', 'PLAN_NOT_FOUND');
    }

    invalidateActivePlansCache();
    return result;
  }

  async listActivePlans(): Promise<SubscriptionPlan[]> {
    const cached = activePlansCache.get(ACTIVE_PLANS_CACHE_KEY);
    if (cached) {
      return cached;
    }

    const plans = await subscriptionRepository.listActivePlans();
    activePlansCache.set(ACTIVE_PLANS_CACHE_KEY, plans);
    return plans;
  }

  async getCurrentSubscription(tenantId: string) {
    const state = await subscriptionRepository.getTenantSubscriptionState(tenantId);
    if (!state) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return state;
  }

  async createCheckout(
    tenantId: string,
    profileId: string,
    input: CreateCheckoutInput
  ) {
    const plan = await subscriptionRepository.findPlanById(input.planId);
    if (!plan || !plan.isActive) {
      throw AppError.notFound('Selected subscription plan is unavailable', 'PLAN_NOT_FOUND');
    }

    const { tenant, profile } =
      await subscriptionRepository.findTenantAndProfileForCheckout(
        tenantId,
        profileId
      );
    if (!tenant || !profile) {
      throw AppError.notFound('Tenant or profile not found', 'TENANT_NOT_FOUND');
    }

    const provider: PaymentProvider = 'DIRECT_UPI';
    const orderId = crypto.randomUUID();
    const baseUrl = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
    const providerOrderId = `upi_${orderId}`;
    const checkoutUrl = `${baseUrl}/api/v1/subscriptions/demo-checkout/${encodeURIComponent(orderId)}`;

    const order = await subscriptionRepository.createOrder({
      id: orderId,
      tenantId,
      planId: plan.id,
      initiatedByProfileId: profileId,
      provider,
      providerOrderId,
      checkoutUrl,
      amountPaise: plan.pricePaise
    });

    return {
      orderId: order.id,
      checkoutUrl: order.checkoutUrl,
      amountPaise: order.amountPaise,
      provider: order.provider
    };
  }

  async renderDemoCheckoutPage(orderId: string): Promise<string> {
    if (!isDemoCheckoutEnabled()) {
      throw AppError.notFound('Demo checkout is disabled', 'DEMO_DISABLED');
    }

    const order = await subscriptionRepository.findOrderWithDetails(orderId);
    if (!order) {
      throw AppError.notFound('Subscription order not found', 'ORDER_NOT_FOUND');
    }

    const amountDisplay = formatInrFromPaise(order.amountPaise);
    const baseUrl = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
    const payAction = `${baseUrl}/api/v1/subscriptions/demo-checkout/${encodeURIComponent(order.id)}/confirm?action=pay`;
    const cancelAction = `${baseUrl}/api/v1/subscriptions/demo-checkout/${encodeURIComponent(order.id)}/confirm?action=cancel`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Jeenora AI — Subscription Checkout</title>
</head>
<body style="margin:0;padding:24px;background:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:440px;margin:24px auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,0.06);">
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
      <div style="width:40px;height:40px;border-radius:12px;background:#1D4ED8;color:#FFFFFF;font-weight:700;font-size:18px;display:flex;align-items:center;justify-content:center;">J</div>
      <div>
        <div style="font-size:16px;font-weight:700;color:#0F172A;">Jeenora AI</div>
        <div style="font-size:12px;color:#64748B;">Demo UPI / Gateway Checkout</div>
      </div>
    </div>
    <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px;margin-bottom:20px;">
      <div style="font-size:12px;color:#64748B;margin-bottom:4px;">Workspace</div>
      <div style="font-size:15px;font-weight:600;color:#0F172A;margin-bottom:12px;">${escapeHtml(order.tenant.businessName)}</div>
      <div style="display:flex;justify-content:space-between;align-items:baseline;">
        <div>
          <div style="font-size:12px;color:#64748B;">Selected Plan</div>
          <div style="font-size:15px;font-weight:700;color:#1D4ED8;">${escapeHtml(order.plan.name)} (${order.plan.billingCycleDays} days)</div>
        </div>
        <div style="font-size:24px;font-weight:800;color:#0F172A;">${escapeHtml(amountDisplay)}</div>
      </div>
    </div>
    <form method="POST" action="${payAction}" style="margin-bottom:12px;">
      <button type="submit" style="width:100%;height:48px;border:none;border-radius:12px;background:#16A34A;color:#FFFFFF;font-size:15px;font-weight:700;cursor:pointer;">
        Simulate Successful UPI Payment (${escapeHtml(amountDisplay)})
      </button>
    </form>
    <form method="POST" action="${cancelAction}">
      <button type="submit" style="width:100%;height:44px;border:1px solid #E2E8F0;border-radius:12px;background:#FFFFFF;color:#475569;font-size:14px;font-weight:600;cursor:pointer;">
        Cancel Payment
      </button>
    </form>
  </div>
</body>
</html>`;
  }

  async completeDemoCheckout(
    orderId: string,
    action: 'pay' | 'cancel'
  ): Promise<string> {
    if (!isDemoCheckoutEnabled()) {
      throw AppError.notFound('Demo checkout is disabled', 'DEMO_DISABLED');
    }

    const order = await subscriptionRepository.findOrderWithDetails(orderId);
    if (!order) {
      throw AppError.notFound('Subscription order not found', 'ORDER_NOT_FOUND');
    }

    if (action === 'pay') {
      const result = await subscriptionRepository.activateOrderAtomic({
        orderId: order.id,
        providerPaymentId: `demo_pay_${order.id.slice(0, 12)}`
      });
      if (result.found && result.tenantId) {
        invalidateTenantActivationCaches(result.tenantId);
      }
      return `${env.APP_DEEP_LINK_SCHEME}://subscription/callback?orderId=${encodeURIComponent(order.id)}&status=paid`;
    }

    await subscriptionRepository.markOrderStatusIfCreated(order.id, 'FAILED');
    return `${env.APP_DEEP_LINK_SCHEME}://subscription/callback?orderId=${encodeURIComponent(order.id)}&status=cancelled`;
  }

  buildAppRedirectUrl(params: {
    orderId?: string;
    status?: string;
  }): string {
    const resolvedStatus =
      params.status?.toLowerCase() === 'paid'
        ? 'paid'
        : params.status?.toLowerCase() || 'cancelled';

    const query = new URLSearchParams();
    if (params.orderId) {
      query.set('orderId', params.orderId);
    }
    query.set('status', resolvedStatus);
    return `${env.APP_DEEP_LINK_SCHEME}://subscription/callback?${query.toString()}`;
  }
}

export const subscriptionService = new SubscriptionService();
