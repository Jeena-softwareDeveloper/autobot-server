import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { recoveryController } from './recovery.controller.js';
import {
  createPaymentLinkBodySchema,
  listDuesQuerySchema,
  markPaidBodySchema,
  recoveryInvoiceIdParamsSchema
} from './recovery.validation.js';

export async function recoveryRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get('/summary', recoveryController.getSummary.bind(recoveryController));

    authenticatedApp.get(
      '/dues',
      {
        preHandler: [validateRequest({ query: listDuesQuerySchema })]
      },
      recoveryController.listDues.bind(recoveryController)
    );

    authenticatedApp.post(
      '/invoices/:invoiceId/payment-link',
      {
        preHandler: [
          validateRequest({
            params: recoveryInvoiceIdParamsSchema,
            body: createPaymentLinkBodySchema
          })
        ]
      },
      recoveryController.createPaymentLink.bind(recoveryController)
    );

    authenticatedApp.post(
      '/invoices/:invoiceId/mark-paid',
      {
        preHandler: [
          validateRequest({
            params: recoveryInvoiceIdParamsSchema,
            body: markPaidBodySchema
          })
        ]
      },
      recoveryController.markPaid.bind(recoveryController)
    );

    authenticatedApp.post(
      '/:invoiceId/mark-paid',
      {
        preHandler: [
          validateRequest({
            params: recoveryInvoiceIdParamsSchema,
            body: markPaidBodySchema
          })
        ]
      },
      recoveryController.markPaid.bind(recoveryController)
    );
  });
}
