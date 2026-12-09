// In-memory admin session token (never persisted in localStorage/sessionStorage)
let adminBearerToken: string | null = null;

export function setAdminBearerToken(token: string | null): void {
  adminBearerToken = token;
}

export function getAdminBearerToken(): string | null {
  return adminBearerToken;
}

export function getAdminRequestHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'StreamVault',
    ...extra,
  };
  if (adminBearerToken) {
    headers.Authorization = `Bearer ${adminBearerToken}`;
  }
  return headers;
}
