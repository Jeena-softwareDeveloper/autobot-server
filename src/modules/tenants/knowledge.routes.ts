import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { knowledgeController } from './knowledge.controller.js';
import {
  createKnowledgeDocumentBodySchema,
  knowledgeDocumentParamsSchema,
  listKnowledgeDocumentsQuerySchema
} from './knowledge.validation.js';

export async function knowledgeRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', tenantGuard);

  app.post(
    '/',
    {
      preHandler: [validateRequest({ body: createKnowledgeDocumentBodySchema })]
    },
    knowledgeController.createDocument.bind(knowledgeController)
  );

  app.post(
    '/upload',
    knowledgeController.uploadFileDocument.bind(knowledgeController)
  );

  app.get(
    '/',
    {
      preHandler: [validateRequest({ query: listKnowledgeDocumentsQuerySchema })]
    },
    knowledgeController.listDocuments.bind(knowledgeController)
  );

  app.delete(
    '/:documentId',
    {
      preHandler: [validateRequest({ params: knowledgeDocumentParamsSchema })]
    },
    knowledgeController.deleteDocument.bind(knowledgeController)
  );
}
