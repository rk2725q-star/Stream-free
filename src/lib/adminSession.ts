const ADMIN_TOKEN_STORAGE_KEY = 'sv_admin_bearer_v1';

function readStoredAdminToken(): string | null {
  try {
    const val = localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

let adminBearerToken: string | null =
  typeof window !== 'undefined' ? readStoredAdminToken() : null;

export function setAdminBearerToken(token: string | null): void {
  adminBearerToken = token && token.trim() ? token.trim() : null;
  try {
    if (adminBearerToken) {
      localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, adminBearerToken);
    } else {
      localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction errors
  }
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
