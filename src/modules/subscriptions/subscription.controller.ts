import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../utils/appError.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { subscriptionService } from './subscription.service.js';
import {
  callbackRedirectQuerySchema,
  createCheckoutBodySchema,
  createPlanBodySchema,
  demoCheckoutActionQuerySchema,
  orderIdParamsSchema,
  planIdParamsSchema,
  updatePlanBodySchema
} from './subscription.validation.js';

export class SubscriptionController {
  async listAllPlansAdmin(
    _request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const plans = await subscriptionService.listAllPlansAdmin();
    return sendSuccess(reply, plans, 200);
  }

  async createPlanAdmin(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const body = createPlanBodySchema.parse(request.body);
    const plan = await subscriptionService.createPlanAdmin(adminProfileId, body);
    return sendSuccess(reply, plan, 201);
  }

  async updatePlanAdmin(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const params = planIdParamsSchema.parse(request.params);
    const body = updatePlanBodySchema.parse(request.body);
    const plan = await subscriptionService.updatePlanAdmin(
      adminProfileId,
      params.planId,
      body
    );
    return sendSuccess(reply, plan, 200);
  }

  async deletePlanAdmin(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const params = planIdParamsSchema.parse(request.params);
    const result = await subscriptionService.deletePlanAdmin(
      adminProfileId,
      params.planId
    );
    return sendSuccess(reply, result, 200);
  }

  async listActivePlans(
    _request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const plans = await subscriptionService.listActivePlans();
    return sendSuccess(reply, plans, 200);
  }

  async getCurrentSubscription(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Missing tenant context', 'TENANT_CONTEXT_MISSING');
    }

    const summary = await subscriptionService.getCurrentSubscription(tenantId);
    return sendSuccess(reply, summary, 200);
  }

  async createCheckout(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    const profileId = request.auth?.profileId;
    if (!tenantId || !profileId) {
      throw AppError.forbidden('Missing tenant context', 'TENANT_CONTEXT_MISSING');
    }

    const body = createCheckoutBodySchema.parse(request.body);
    const checkout = await subscriptionService.createCheckout(
      tenantId,
      profileId,
      body
    );
    return sendSuccess(reply, checkout, 201);
  }

  async renderDemoCheckout(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const params = orderIdParamsSchema.parse(request.params);
    const html = await subscriptionService.renderDemoCheckoutPage(params.orderId);
    return reply
      .code(200)
      .header('content-type', 'text/html; charset=utf-8')
      .send(html);
  }

  async confirmDemoCheckout(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const params = orderIdParamsSchema.parse(request.params);
    const query = demoCheckoutActionQuerySchema.parse(request.query);
    const redirectUrl = await subscriptionService.completeDemoCheckout(
      params.orderId,
      query.action
    );
    return reply.redirect(redirectUrl, 302);
  }

  async callbackRedirect(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const query = callbackRedirectQuerySchema.parse(request.query);
    const redirectUrl = subscriptionService.buildAppRedirectUrl({
      orderId: query.orderId,
      status: query.status
    });
    return reply.redirect(redirectUrl, 302);
  }
}

export const subscriptionController = new SubscriptionController();
