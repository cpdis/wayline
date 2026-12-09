/**
 * Origin and rate-limit checks for Worker code outside api/* (e.g. room WebSocket upgrades).
 * Same rules as the ported endpoints; limits must be one of the RATE_LIMIT_* binding values
 * (20, 30, 60, 90, 120 per minute per IP) to be distributed, otherwise the per-isolate fallback applies.
 */
export { checkRateLimit, getClientIp, guardApiRequest, isAllowedOrigin } from '../../api/_guard';
export { configureWorkerPlatform } from './platform';
