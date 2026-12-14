export { createServiceApp } from './app.ts'
export { readPort } from './config.ts'
export { mountHealth, type HealthReport } from './health.ts'
export { serve } from './serve.ts'
export { parseDidDocument, PlcResolver, type AtprotoIdentity } from './identity.ts'
export { didWebHost, DidResolver, DidWebResolver } from './did-web.ts'
export {
  AuthError,
  bearerToken,
  CachedSigningKeys,
  serviceIssuers,
  verifyServiceAuth,
  type ServiceAuthOptions,
  type SigningKeyId,
  type SigningKeyResolver,
} from './service-auth.ts'
