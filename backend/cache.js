import { LRUCache } from 'lru-cache';
import crypto from 'crypto';

export const apiCache = new LRUCache({
  max: 500,
  maxSize: 50 * 1024 * 1024,
  sizeCalculation: (value) => {
    try { return Buffer.byteLength(JSON.stringify(value), 'utf-8'); }
    catch { return 1024; }
  },
  ttl: 1000 * 60 * 5,
});

export function getCacheKey(prompt) {
  return crypto.createHash('sha256').update(prompt).digest('hex');
}

export async function queryWithCache(prompt, queryFn) {
  const key = getCacheKey(prompt);
  const cached = apiCache.get(key);
  if (cached) return cached;

  const result = await queryFn(prompt);
  apiCache.set(key, result);
  return result;
}

export const fileCache = new LRUCache({
  max: 100,
  maxSize: 10 * 1024 * 1024,
  sizeCalculation: (value) => Buffer.byteLength(value, 'utf-8'),
  ttl: 1000 * 30,
});

export function getCachedFile(filePath) {
  return fileCache.get(filePath);
}

export function setCachedFile(filePath, content) {
  fileCache.set(filePath, content);
}

export function invalidateCachedFile(filePath) {
  fileCache.delete(filePath);
}

const sessionCache = new Map();

export function getSessionFromCache(sessionId) {
  return sessionCache.get(sessionId);
}

export function setSessionInCache(sessionId, state) {
  sessionCache.set(sessionId, state);
}

export function removeSessionFromCache(sessionId) {
  sessionCache.delete(sessionId);
}

export async function flushSessionCache(db) {
  for (const [id, state] of sessionCache) {
    const { summary, logs } = state;
    const { updateSession } = await import('./database.js');
    updateSession(db, id, { summary, logs });
  }
}
