import type { D1Database, Fetcher, Ai } from '@cloudflare/workers-types';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  AI?: Ai;
  NODE_ENV?: string;
  APP_URL?: string;
  ENABLE_WORKERS_AI?: string;
  MOONPRO_WORKERS_AI_MODEL?: string;
  MOONPRO_LLAMACPP_URL?: string;
  MOONPRO_OLLAMA_URL?: string;
  MOONPRO_INFERENCE_AUTH_TOKEN?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: 'user' | 'admin';
  sessionId?: string;
  apiKeyId?: string;
  apiKeyScopes?: string[];
}

export interface AppVariables {
  user?: AuthUser;
}
