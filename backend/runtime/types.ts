import type { Env } from '../../env.d.ts';

export interface AuthUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: 'user' | 'admin';
  authMethod: 'session' | 'api_key';
  sessionId?: string;
  apiKeyId?: string;
  apiScopes?: string[];
}

export type AuthenticatedUser = AuthUser;

export type AuthFailureCode =
  | 'AUTHENTICATION_REQUIRED'
  | 'SESSION_EXPIRED'
  | 'INVALID_SESSION'
  | 'CSRF_VALIDATION_FAILED'
  | 'ACCOUNT_DISABLED';

declare global {
  interface EnvBindings extends Env {}
}

export interface WorkerAppVariables {
  authUser?: AuthUser;
  authFailure?: { code: AuthFailureCode; message: string };
}

export type HonoAppEnv = {
  Bindings: Env;
  Variables: WorkerAppVariables;
};
