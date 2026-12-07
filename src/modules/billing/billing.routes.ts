import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { billingController } from './billing.controller.js';
import {
  createInvoiceBodySchema,
  invoiceIdParamsSchema,
  listInvoicesQuerySchema
} from './billing.validation.js';

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', tenantGuard);

  app.post('/voice-parse', billingController.voiceParse.bind(billingController));

  app.post(
    '/invoices',
    {
      preHandler: [validateRequest({ body: createInvoiceBodySchema })]
    },
    billingController.createInvoice.bind(billingController)
  );

  app.get(
    '/invoices',
    {
      preHandler: [validateRequest({ query: listInvoicesQuerySchema })]
    },
    billingController.listInvoices.bind(billingController)
  );

  app.get(
    '/invoices/:invoiceId',
    {
      preHandler: [validateRequest({ params: invoiceIdParamsSchema })]
    },
    billingController.getInvoice.bind(billingController)
  );

  app.post(
    '/invoices/:invoiceId/send',
    {
      preHandler: [validateRequest({ params: invoiceIdParamsSchema })]
    },
    billingController.sendInvoice.bind(billingController)
  );

  app.get(
    '/invoices/:invoiceId/pdf',
    {
      preHandler: [validateRequest({ params: invoiceIdParamsSchema })]
    },
    billingController.downloadInvoicePdf.bind(billingController)
  );
}
