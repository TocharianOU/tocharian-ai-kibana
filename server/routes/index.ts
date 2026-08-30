import type { IRouter } from '@kbn/core/server';
import type { Svc } from './helpers';
import { registerAdminRoutes } from './admin';
import { registerApiRoutes } from './api';
import { registerCatalogRoutes } from './catalog';
import { registerChatRoutes } from './chat';

export function registerRoutes(router: IRouter, svc: Svc) {
  registerAdminRoutes(router, svc);
  registerChatRoutes(router, svc);
  registerCatalogRoutes(router, svc);
  registerApiRoutes(router, svc);
}
