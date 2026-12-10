import type { FastifyReply, FastifyRequest } from 'fastify';
import { transcribeAudio } from '../../integrations/speechClient.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { tenantFilesService } from '../engine/tenantFiles.service.js';
import { metaAdsService } from './metaAds.service.js';
import { oauthService } from './oauth.service.js';
import { tenantService } from './tenant.service.js';
import type {
  CreateMetaAdCampaignInput,
  CreateTenantInput,
  MetaCampaignParams,
  OAuthCallbackQuery,
  OAuthProviderParams,
  OnboardingDraftInput,
  PolishBusinessDetailsInput,
  TenantOnboardingInput,
  UpdateBotConfigInput,
  UpdateBusinessProfileInput,
  UpdateMetaCampaignStatusInput,
  UpdateSalesPlaybookInput,
  UpdateUpiConfigInput
} from './tenant.validation.js';

function requireTenantId(request: FastifyRequest): string {
  const tenantId = request.tenant?.tenantId;
  if (!tenantId) {
    throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
  }
  return tenantId;
}

export class TenantController {
  async createTenant(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const body = request.body as CreateTenantInput;
    const result = await tenantService.createTenant(profileId, body);
    return sendSuccess(reply, result, 201);
  }

  async listMyTenants(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const result = await tenantService.listMyTenants(profileId);
    return sendSuccess(reply, result, 200);
  }

  async getBotConfig(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await tenantService.getBotConfig(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async updateBotConfig(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as UpdateBotConfigInput;
    const result = await tenantService.updateBotConfig(tenantId, profileId, body);
    return sendSuccess(reply, result, 200);
  }

  async getOAuthUrl(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as OAuthProviderParams;
    const result = await oauthService.buildAuthorizationUrl(
      tenantId,
      profileId,
      params.provider
    );
    return sendSuccess(reply, result, 200);
  }

  async oauthCallback(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const params = request.params as OAuthProviderParams;
    const query = request.query as OAuthCallbackQuery;
    const redirectUrl = await oauthService.handleCallback(params.provider, query);
    return reply.redirect(redirectUrl, 302);
  }

  async listOAuthConnections(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await oauthService.listConnections(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async disconnectOAuth(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as OAuthProviderParams;
    const result = await oauthService.disconnect(tenantId, params.provider);
    return sendSuccess(reply, result, 200);
  }

  async getDashboardSummary(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await tenantService.getDashboardSummary(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async getBusinessProfile(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await tenantService.getBusinessProfile(requireTenantId(request));
    return sendSuccess(reply, result, 200);
  }

  async updateBusinessProfile(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as UpdateBusinessProfileInput;
    const result = await tenantService.updateBusinessProfile(requireTenantId(request), body);
    return sendSuccess(reply, result, 200);
  }

  async getAutoSetupSummary(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await tenantService.getAutoSetupSummary(requireTenantId(request));
    return sendSuccess(reply, result, 200);
  }

  async rerunAutoSetup(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await tenantService.rerunAutoSetup(requireTenantId(request));
    return sendSuccess(reply, result, 200);
  }

  async getSalesPlaybook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await tenantService.getSalesPlaybook(requireTenantId(request));
    return sendSuccess(reply, result, 200);
  }

  async updateSalesPlaybook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const body = request.body as UpdateSalesPlaybookInput;
    const result = await tenantService.updateSalesPlaybook(requireTenantId(request), body);
    return sendSuccess(reply, result, 200);
  }

  async getUpiConfig(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await tenantService.getUpiConfig(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async updateUpiConfig(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as UpdateUpiConfigInput;
    const result = await tenantService.updateUpiConfig(tenantId, body);
    return sendSuccess(reply, result, 200);
  }

  async getOnboardingDraft(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const rawHeader = request.headers['x-tenant-id'];
    const headerTenantId = Array.isArray(rawHeader)
      ? rawHeader[0]?.trim()
      : rawHeader?.trim();

    const result = await tenantService.getOnboardingDraft({
      profileId,
      headerTenantId: headerTenantId || undefined
    });
    return sendSuccess(reply, result, 200);
  }

  async saveOnboardingDraft(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const rawHeader = request.headers['x-tenant-id'];
    const headerTenantId = Array.isArray(rawHeader)
      ? rawHeader[0]?.trim()
      : rawHeader?.trim();
    const body = request.body as OnboardingDraftInput;

    const result = await tenantService.saveOnboardingDraft({
      profileId,
      headerTenantId: headerTenantId || undefined,
      input: body
    });
    return sendSuccess(reply, result, 200);
  }

  async completeOnboarding(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const rawHeader = request.headers['x-tenant-id'];
    const headerTenantId = Array.isArray(rawHeader)
      ? rawHeader[0]?.trim()
      : rawHeader?.trim();
    const body = request.body as TenantOnboardingInput;

    const result = await tenantService.completeOnboarding({
      profileId,
      headerTenantId: headerTenantId || undefined,
      input: body
    });
    return sendSuccess(reply, result, 200);
  }

  async transcribeOnboardingAudio(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    if (!request.isMultipart()) {
      throw AppError.badRequest('Multipart audio upload is required', 'MULTIPART_REQUIRED');
    }

    const filePart = await request.file();
    if (!filePart) {
      throw AppError.badRequest('Audio file part is required', 'MISSING_AUDIO_FILE');
    }

    const buffer = await filePart.toBuffer();
    if (buffer.length === 0) {
      throw AppError.badRequest('Uploaded audio file is empty', 'EMPTY_AUDIO_FILE');
    }

    const rawLangField = filePart.fields['language'];
    let language: 'ta' | 'en' | 'hi' | undefined;
    if (
      rawLangField &&
      !Array.isArray(rawLangField) &&
      rawLangField.type === 'field' &&
      (rawLangField.value === 'ta' ||
        rawLangField.value === 'en' ||
        rawLangField.value === 'hi')
    ) {
      language = rawLangField.value;
    }

    const result = await transcribeAudio(
      buffer,
      filePart.filename,
      filePart.mimetype,
      language
    );
    return sendSuccess(reply, result, 200);
  }

  async polishBusinessDetails(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    if (!profileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }

    const rawHeader = request.headers['x-tenant-id'];
    const headerTenantId = Array.isArray(rawHeader)
      ? rawHeader[0]?.trim()
      : rawHeader?.trim();
    const body = request.body as PolishBusinessDetailsInput;

    const result = await tenantService.polishBusinessDetails({
      profileId,
      headerTenantId: headerTenantId || undefined,
      input: body
    });
    return sendSuccess(reply, result, 200);
  }

  async uploadTenantFile(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    if (!request.isMultipart()) {
      throw AppError.badRequest('Multipart file upload is required', 'MULTIPART_REQUIRED');
    }
    const filePart = await request.file();
    if (!filePart) {
      throw AppError.badRequest('File part is required', 'MISSING_FILE');
    }
    const buffer = await filePart.toBuffer();
    const result = await tenantFilesService.saveUploadedFile(tenantId, {
      buffer,
      filename: filePart.filename,
      mimeType: filePart.mimetype
    });
    return sendSuccess(reply, result, 201);
  }

  async serveTenantFile(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const params = request.params as { fileId?: string };
    const query = request.query as { exp?: string; sig?: string };
    const fileId = params.fileId ?? '';
    if (!tenantFilesService.verifySignedFileAccess(fileId, query.exp, query.sig)) {
      throw AppError.forbidden('Invalid or expired file link', 'INVALID_FILE_SIGNATURE');
    }
    const found = tenantFilesService.readUploadedFile(fileId);
    if (!found) {
      throw AppError.notFound('Uploaded file not found or expired', 'FILE_NOT_FOUND');
    }
    // Uploads are user-controlled: only inert media renders inline, everything else downloads.
    const mimeType = found.manifest.mimeType.toLowerCase();
    const inlineSafe = /^(image\/(png|jpe?g|gif|webp)|video\/(mp4|webm)|audio\/[\w.+-]+|application\/pdf)$/.test(mimeType);
    const safeName = found.manifest.fileName.replace(/["\\\r\n]/g, '_');
    return reply
      .header('Content-Type', inlineSafe ? mimeType : 'application/octet-stream')
      .header('Content-Disposition', `${inlineSafe ? 'inline' : 'attachment'}; filename="${safeName}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(found.buffer);
  }

  async createMetaAdCampaign(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as CreateMetaAdCampaignInput;
    const result = await metaAdsService.createMetaAdCampaign(tenantId, body);
    return sendSuccess(reply, result, result.mode === 'CREATED' ? 201 : 200);
  }

  async listMetaAdCampaigns(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await metaAdsService.listCampaigns(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async updateMetaAdCampaignStatus(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as MetaCampaignParams;
    const body = request.body as UpdateMetaCampaignStatusInput;
    const result = await metaAdsService.updateCampaignStatus(
      tenantId,
      params.campaignId,
      body.status
    );
    return sendSuccess(reply, result, 200);
  }
}

export const tenantController = new TenantController();
