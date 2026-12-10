import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { tenantController } from './tenant.controller.js';
import {
  createMetaAdCampaignBodySchema,
  createTenantBodySchema,
  metaCampaignParamsSchema,
  oauthCallbackQuerySchema,
  oauthProviderParamsSchema,
  onboardingDraftBodySchema,
  polishBusinessDetailsBodySchema,
  tenantOnboardingBodySchema,
  updateBotConfigBodySchema,
  updateBusinessProfileBodySchema,
  updateMetaCampaignStatusBodySchema,
  updateSalesPlaybookBodySchema,
  updateUpiConfigBodySchema
} from './tenant.validation.js';

export async function tenantRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/',
    {
      preHandler: [authMiddleware, validateRequest({ body: createTenantBodySchema })]
    },
    tenantController.createTenant.bind(tenantController)
  );

  app.get(
    '/mine',
    {
      preHandler: [authMiddleware]
    },
    tenantController.listMyTenants.bind(tenantController)
  );

  app.get(
    '/bot-config',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.getBotConfig.bind(tenantController)
  );

  app.patch(
    '/bot-config',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ body: updateBotConfigBodySchema })
      ]
    },
    tenantController.updateBotConfig.bind(tenantController)
  );

  app.get(
    '/oauth/connections',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.listOAuthConnections.bind(tenantController)
  );

  app.get(
    '/oauth/:provider/url',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ params: oauthProviderParamsSchema })
      ]
    },
    tenantController.getOAuthUrl.bind(tenantController)
  );

  app.get(
    '/oauth/:provider/callback',
    {
      preHandler: [
        validateRequest({
          params: oauthProviderParamsSchema,
          query: oauthCallbackQuerySchema
        })
      ]
    },
    tenantController.oauthCallback.bind(tenantController)
  );

  app.delete(
    '/oauth/:provider',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ params: oauthProviderParamsSchema })
      ]
    },
    tenantController.disconnectOAuth.bind(tenantController)
  );

  app.get(
    '/dashboard-summary',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.getDashboardSummary.bind(tenantController)
  );

  app.get(
    '/business-profile',
    { preHandler: [authMiddleware, tenantGuard] },
    tenantController.getBusinessProfile.bind(tenantController)
  );

  app.patch(
    '/business-profile',
    {
      preHandler: [authMiddleware, tenantGuard, validateRequest({ body: updateBusinessProfileBodySchema })]
    },
    tenantController.updateBusinessProfile.bind(tenantController)
  );

  app.get(
    '/auto-setup',
    { preHandler: [authMiddleware, tenantGuard] },
    tenantController.getAutoSetupSummary.bind(tenantController)
  );

  app.post(
    '/auto-setup/rerun',
    { preHandler: [authMiddleware, tenantGuard] },
    tenantController.rerunAutoSetup.bind(tenantController)
  );

  app.get(
    '/ai-playbook',
    { preHandler: [authMiddleware, tenantGuard] },
    tenantController.getSalesPlaybook.bind(tenantController)
  );

  app.patch(
    '/ai-playbook',
    {
      preHandler: [authMiddleware, tenantGuard, validateRequest({ body: updateSalesPlaybookBodySchema })]
    },
    tenantController.updateSalesPlaybook.bind(tenantController)
  );

  app.get(
    '/upi-config',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.getUpiConfig.bind(tenantController)
  );

  app.patch(
    '/upi-config',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ body: updateUpiConfigBodySchema })
      ]
    },
    tenantController.updateUpiConfig.bind(tenantController)
  );

  app.get(
    '/onboarding-draft',
    {
      preHandler: [authMiddleware]
    },
    tenantController.getOnboardingDraft.bind(tenantController)
  );

  app.patch(
    '/onboarding-draft',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: onboardingDraftBodySchema })
      ]
    },
    tenantController.saveOnboardingDraft.bind(tenantController)
  );

  app.post(
    '/onboarding',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: tenantOnboardingBodySchema })
      ]
    },
    tenantController.completeOnboarding.bind(tenantController)
  );

  app.post(
    '/transcribe',
    {
      preHandler: [authMiddleware]
    },
    tenantController.transcribeOnboardingAudio.bind(tenantController)
  );

  app.post(
    '/polish-business-details',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: polishBusinessDetailsBodySchema })
      ]
    },
    tenantController.polishBusinessDetails.bind(tenantController)
  );

  app.post(
    '/files/upload',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.uploadTenantFile.bind(tenantController)
  );

  app.get('/files/:fileId', tenantController.serveTenantFile.bind(tenantController));

  app.get(
    '/meta-ads/campaigns',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.listMetaAdCampaigns.bind(tenantController)
  );

  app.post(
    '/meta-ads/campaigns',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ body: createMetaAdCampaignBodySchema })
      ]
    },
    tenantController.createMetaAdCampaign.bind(tenantController)
  );

  app.post(
    '/meta-ads/campaigns/:campaignId/status',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({
          params: metaCampaignParamsSchema,
          body: updateMetaCampaignStatusBodySchema
        })
      ]
    },
    tenantController.updateMetaAdCampaignStatus.bind(tenantController)
  );
}

export async function singularTenantOnboardingRoutes(
  app: FastifyInstance
): Promise<void> {
  app.get(
    '/onboarding-draft',
    {
      preHandler: [authMiddleware]
    },
    tenantController.getOnboardingDraft.bind(tenantController)
  );

  app.patch(
    '/onboarding-draft',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: onboardingDraftBodySchema })
      ]
    },
    tenantController.saveOnboardingDraft.bind(tenantController)
  );

  app.post(
    '/onboarding',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: tenantOnboardingBodySchema })
      ]
    },
    tenantController.completeOnboarding.bind(tenantController)
  );

  app.post(
    '/transcribe',
    {
      preHandler: [authMiddleware]
    },
    tenantController.transcribeOnboardingAudio.bind(tenantController)
  );

  app.post(
    '/polish-business-details',
    {
      preHandler: [
        authMiddleware,
        validateRequest({ body: polishBusinessDetailsBodySchema })
      ]
    },
    tenantController.polishBusinessDetails.bind(tenantController)
  );

  app.post(
    '/files/upload',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.uploadTenantFile.bind(tenantController)
  );

  app.get('/files/:fileId', tenantController.serveTenantFile.bind(tenantController));

  app.get(
    '/meta-ads/campaigns',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    tenantController.listMetaAdCampaigns.bind(tenantController)
  );

  app.post(
    '/meta-ads/campaigns',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({ body: createMetaAdCampaignBodySchema })
      ]
    },
    tenantController.createMetaAdCampaign.bind(tenantController)
  );

  app.post(
    '/meta-ads/campaigns/:campaignId/status',
    {
      preHandler: [
        authMiddleware,
        tenantGuard,
        validateRequest({
          params: metaCampaignParamsSchema,
          body: updateMetaCampaignStatusBodySchema
        })
      ]
    },
    tenantController.updateMetaAdCampaignStatus.bind(tenantController)
  );
}
