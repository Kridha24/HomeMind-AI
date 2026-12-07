import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, TokenPayload } from '../utils/jwt';
import { prisma } from '../repositories/db';

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload & { isVerified?: boolean; isActive?: boolean };
  householdVerified?: boolean;
}

// =========================================================================
// Short-lived Auth Context Cache (cuts 2 sequential DB round-trips per API
// call down to <1ms, while remaining strictly invalidated on every security
// mutation: role change, household change, removal, logout-all, delete).
// =========================================================================
interface CachedAuthRecord {
  role: string;
  householdId: string;
  isVerified: boolean;
  isActive: boolean;
  householdActive: boolean;
  expiresAt: number;
}

const AUTH_CACHE_TTL_MS = 30_000; // 30 seconds
const authContextCache = new Map<string, CachedAuthRecord>();

export function invalidateAuthCache(userId?: string): void {
  if (!userId) return;
  authContextCache.delete(userId);
}

export function invalidateHouseholdAuthCache(householdId?: string): void {
  if (!householdId) return;
  for (const [uid, entry] of authContextCache.entries()) {
    if (entry.householdId === householdId) {
      authContextCache.delete(uid);
    }
  }
}

export function clearAuthCache(): void {
  authContextCache.clear();
}

// Periodic pruning so cache never grows unbounded
setInterval(() => {
  const now = Date.now();
  for (const [uid, entry] of authContextCache.entries()) {
    if (entry.expiresAt <= now) {
      authContextCache.delete(uid);
    }
  }
}, 60_000).unref();

/**
 * Enterprise Authentication Middleware
 * Verifies 15-minute Bearer JWT Access Token and validates active user + household in a single DB query (cached 30s)
 */
export const authenticate = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  let payload: TokenPayload;
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired access token', isExpired: true });
  }

  try {
    const now = Date.now();
    const cached = authContextCache.get(payload.userId);
    if (cached && cached.expiresAt > now) {
      if (!cached.isActive) {
        return res.status(403).json({ error: 'Account is deactivated or invalid' });
      }
      req.user = {
        ...payload,
        role: cached.role,
        householdId: cached.householdId,
        isVerified: cached.isVerified,
        isActive: cached.isActive,
      };
      req.householdVerified = cached.householdActive;
      return next();
    }

    // Single joined DB query fetches user status + household status together
    const dbUser = await prisma.user.findFirst({
      where: { id: payload.userId, softDelete: false },
      select: {
        id: true,
        role: true,
        householdId: true,
        isVerified: true,
        isActive: true,
        household: {
          select: { id: true, softDelete: true },
        },
      },
    });

    if (!dbUser || !dbUser.isActive) {
      authContextCache.delete(payload.userId);
      return res.status(403).json({ error: 'Account is deactivated or invalid' });
    }

    const householdActive = Boolean(dbUser.household && !dbUser.household.softDelete);
    authContextCache.set(payload.userId, {
      role: dbUser.role,
      householdId: dbUser.householdId,
      isVerified: dbUser.isVerified,
      isActive: dbUser.isActive,
      householdActive,
      expiresAt: now + AUTH_CACHE_TTL_MS,
    });

    req.user = {
      ...payload,
      role: dbUser.role,
      householdId: dbUser.householdId,
      isVerified: dbUser.isVerified,
      isActive: dbUser.isActive,
    };
    req.householdVerified = householdActive;

    next();
  } catch (err) {
    return res.status(503).json({ error: 'Authentication service temporarily unavailable' });
  }
};

/**
 * Household Context Attachment Middleware
 * Reuses the household validation already performed in authenticate() when available
 */
export const attachHousehold = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user?.householdId) {
    return res.status(400).json({ error: 'Household context missing from token' });
  }

  if (req.householdVerified === true) {
    return next();
  }

  const household = await prisma.household.findFirst({
    where: { id: req.user.householdId, softDelete: false },
    select: { id: true },
  });

  if (!household) {
    return res.status(404).json({ error: 'Household not found or inactive' });
  }

  req.householdVerified = true;
  next();
};

/**
 * Role-Based Access Control (RBAC) Middleware
 * Enforces permissions: OWNER, CO-OWNER, ADMIN, MEMBER, GUEST
 */
export const authorize = (allowedRoles: string[]) => {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthenticated request' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Insufficient permissions. Required: ${allowedRoles.join(', ')}. Current: ${req.user.role}`,
      });
    }

    next();
  };
};

/**
 * Session Validation Middleware
 */
export const validateSession = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user?.userId) {
    return res.status(401).json({ error: 'Invalid session' });
  }
  next();
};

/**
 * P0 Tenant Security Helpers
 */
export function getAuthenticatedUser(req: AuthenticatedRequest) {
  if (!req.user?.userId) {
    throw new Error('Authentication required');
  }
  return req.user;
}

export function requireHouseholdMembership(req: AuthenticatedRequest): string {
  const user = getAuthenticatedUser(req);
  if (!user.householdId) {
    throw new Error('User does not belong to any active household');
  }
  return user.householdId;
}

export function requireHouseholdRole(req: AuthenticatedRequest, allowedRoles: string[]): void {
  const user = getAuthenticatedUser(req);
  if (!allowedRoles.includes(user.role)) {
    throw new Error(`Insufficient permissions. Required: ${allowedRoles.join(', ')}`);
  }
}

export function assertResourceBelongsToHousehold(
  resourceHouseholdId: string,
  userHouseholdId: string
): void {
  if (resourceHouseholdId !== userHouseholdId) {
    throw new Error('Access denied: resource belongs to a different household');
  }
}
