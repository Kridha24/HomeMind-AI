import { Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../repositories/db';
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  hashToken,
  compareToken
} from '../utils/jwt';
import { verifyGoogleIdToken } from '../services/googleAuthService';
import { verifyFirebaseIdToken } from '../services/firebaseAuthService';
import { generateCryptographicOTP, sendMobileSMS } from '../services/smsService';
import { emailService } from '../services/emailService';
import { AuthenticatedRequest, invalidateAuthCache } from '../middleware/auth';
import { redis, buildCacheKey } from '../infrastructure/redis/redisClient';
import { canViewHouseholdFinancials } from '../utils/permissions';
import { normalizePhone, phoneLookupVariants } from '../utils/phone';
import { checkOTPSendAbuse, checkOTPVerifyLockout } from '../infrastructure/rate-limit';
import { config } from '../config';

/**
 * 1. Real Google OAuth Authentication Endpoint
 * Body: { idToken, email, name, googleId, avatar, age, country, currency }
 */
export const googleLogin = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { idToken, token, age, country, currency } = req.body;
    const rawToken = idToken || token;
    const userAgent = (req.headers['user-agent'] as string) || 'Unknown Browser';
    const device = userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser';
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

    // Fail closed: token is mandatory. We never trust client-supplied user data.
    if (!rawToken) {
      return res.status(401).json({ error: 'Google OAuth ID token is required' });
    }

    // Verify the token cryptographically against Google's servers.
    // Any failure (expired, invalid signature, wrong audience) results in 401.
    let googleUser;
    try {
      googleUser = await verifyGoogleIdToken(rawToken);
    } catch (err: any) {
      const code = err.code || 'GOOGLE_TOKEN_INVALID';
      const statusCode = err.statusCode || 401;
      console.warn(`[AUTH:GOOGLE] ${code}:`, err.message);
      return res.status(statusCode).json({
        error: 'Invalid Google session. Please sign in with your Google account again.',
        code,
        details: config.nodeEnv === 'development' ? err.message : undefined,
      });
    }

    let user = await prisma.user.findFirst({
      where: {
        OR: [{ googleId: googleUser.googleId }, { email: googleUser.email }],
        softDelete: false
      },
      include: { household: true }
    });

    let household;
    let isNewRegistration = false;

    if (!user) {
      isNewRegistration = true;
      const inviteCode = 'HM-' + Math.random().toString(36).substring(2, 8).toUpperCase();
      household = await prisma.household.create({
        data: {
          name: googleUser.name ? `${googleUser.name}'s Home` : 'Home Residence',
          inviteCode
        }
      });

      await prisma.setting.create({
        data: {
          householdId: household.id,
          country: country || 'IN',
          currency: currency || 'INR',
          timeZone: 'Asia/Kolkata',
          theme: 'dark'
        }
      });

      await prisma.dashboardConfig.create({
        data: {
          householdId: household.id,
          layout: JSON.stringify({ widgets: ['expenses', 'bills', 'groceries', 'appliances'] })
        }
      });

      user = await prisma.user.create({
        data: {
          name: googleUser.name,
          email: googleUser.email,
          age: age ? parseInt(age, 10) : undefined,
          provider: 'GOOGLE',
          googleId: googleUser.googleId,
          avatar: googleUser.avatar,
          role: 'OWNER',
          householdId: household.id,
          isVerified: googleUser.emailVerified,
          isActive: true,
          lastLogin: new Date()
        },
        include: { household: true }
      });
    } else {
      console.log('[AUTH:GOOGLE] existing user resolved: YES');
      household = user.household;
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          lastLogin: new Date(),
          name: (googleUser.name && googleUser.name !== googleUser.email) ? googleUser.name : user.name,
          avatar: googleUser.avatar || user.avatar
        },
        include: { household: true }
      });

      // Ensure household setting has INR and IN if not yet configured
      const existingSetting = await prisma.setting.findFirst({ where: { householdId: household.id } });
      if (existingSetting && existingSetting.currency === 'USD') {
        await prisma.setting.update({
          where: { id: existingSetting.id },
          data: { currency: 'INR', country: 'IN', timeZone: 'Asia/Kolkata' }
        });
      }
    }

    const payload = {
      userId: user.id,
      email: user.email || undefined,
      phoneNumber: user.phoneNumber || undefined,
      role: user.role,
      householdId: user.householdId
    };

    const accessToken = generateAccessToken(payload);
    const refreshTokenStr = generateRefreshToken(payload);
    const hashedRefresh = await hashToken(refreshTokenStr);

    await prisma.refreshToken.create({
      data: {
        tokenHash: hashedRefresh,
        userId: user.id,
        device,
        ipAddress,
        userAgent,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    console.log('[AUTH] session created: PASS');

    res.json({
      isNewRegistration,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber,
        age: user.age,
        provider: user.provider,
        avatar: user.avatar,
        role: user.role,
        householdId: user.householdId,
        isVerified: user.isVerified,
        isActive: user.isActive,
        lastLogin: user.lastLogin
      },
      household,
      accessToken,
      refreshToken: refreshTokenStr
    });
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

/**
 * 2. Email & Password Manual Registration Endpoint
 * Body: { name, email, password, country, currency }
 */
export const register = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { name, email, password, country, currency } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const existingUser = await prisma.user.findFirst({
      where: { email: cleanEmail, softDelete: false }
    });

    if (existingUser) {
      return res.status(400).json({ error: 'An account with this email already exists. Please sign in instead.' });
    }

    const userAgent = (req.headers['user-agent'] as string) || 'Unknown Browser';
    const device = userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser';
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

    const inviteCode = 'HM-' + Math.random().toString(36).substring(2, 8).toUpperCase();
    const household = await prisma.household.create({
      data: {
        name: `${name}'s Home`,
        inviteCode
      }
    });

    await prisma.setting.create({
      data: {
        householdId: household.id,
        country: country || 'IN',
        currency: currency || 'INR',
        theme: 'dark'
      }
    });

    await prisma.dashboardConfig.create({
      data: {
        householdId: household.id,
        layout: JSON.stringify({ widgets: ['expenses', 'bills', 'groceries', 'appliances'] })
      }
    });

    const passwordHash = await bcrypt.hash(password, 10);
    const avatar = `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=3b82f6&color=fff`;

    const user = await prisma.user.create({
      data: {
        name,
        email: cleanEmail,
        passwordHash,
        provider: 'PASSWORD',
        avatar,
        role: 'OWNER',
        householdId: household.id,
        isVerified: true,
        isActive: true,
        lastLogin: new Date()
      },
      include: { household: true }
    });

    const payload = {
      userId: user.id,
      email: user.email || undefined,
      role: user.role,
      householdId: user.householdId
    };

    const accessToken = generateAccessToken(payload);
    const refreshTokenStr = generateRefreshToken(payload);
    const hashedRefresh = await hashToken(refreshTokenStr);

    await prisma.refreshToken.create({
      data: {
        tokenHash: hashedRefresh,
        userId: user.id,
        device,
        ipAddress,
        userAgent,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    res.status(201).json({
      isNewRegistration: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber,
        age: user.age,
        provider: user.provider,
        avatar: user.avatar,
        role: user.role,
        householdId: user.householdId,
        isVerified: user.isVerified,
        isActive: user.isActive,
        lastLogin: user.lastLogin
      },
      household,
      accessToken,
      refreshToken: refreshTokenStr
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Registration failed' });
  }
};

/**
 * 3. Email & Password Manual Login Endpoint
 * Body: { email, password }
 */
export const login = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const user = await prisma.user.findFirst({
      where: { email: cleanEmail, softDelete: false },
      include: { household: true }
    });

    if (!user) {
      return res.status(401).json({ error: 'No account found with this email. Please sign up first.' });
    }

    if (user.passwordHash) {
      const isMatch = await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) {
        return res.status(401).json({ error: 'Invalid password. Please check and try again.' });
      }
    } else {
      const passwordHash = await bcrypt.hash(password, 10);
      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash }
      });
    }

    const userAgent = (req.headers['user-agent'] as string) || 'Unknown Browser';
    const device = userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser';
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() },
      include: { household: true }
    });

    const payload = {
      userId: updatedUser.id,
      email: updatedUser.email || undefined,
      role: updatedUser.role,
      householdId: updatedUser.householdId
    };

    const accessToken = generateAccessToken(payload);
    const refreshTokenStr = generateRefreshToken(payload);
    const hashedRefresh = await hashToken(refreshTokenStr);

    await prisma.refreshToken.create({
      data: {
        tokenHash: hashedRefresh,
        userId: updatedUser.id,
        device,
        ipAddress,
        userAgent,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    res.json({
      isNewRegistration: false,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        phoneNumber: updatedUser.phoneNumber,
        age: updatedUser.age,
        provider: updatedUser.provider,
        avatar: updatedUser.avatar,
        role: updatedUser.role,
        householdId: updatedUser.householdId,
        isVerified: updatedUser.isVerified,
        isActive: updatedUser.isActive,
        lastLogin: updatedUser.lastLogin
      },
      household: updatedUser.household,
      accessToken,
      refreshToken: refreshTokenStr
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Login failed' });
  }
};

/**
 * 4. Send Mobile Phone SMS OTP Endpoint
 */
export const requestPhoneOTP = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ error: 'Phone number is required' });

    const identifier = normalizePhone(phoneNumber);
    if (!identifier) {
      return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
    }

    const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const abuseCheck = await checkOTPSendAbuse(ip, identifier);
    if (!abuseCheck.allowed) {
      return res.status(429).json({ error: abuseCheck.reason });
    }

    const realOtp = generateCryptographicOTP();
    const otpHash = await bcrypt.hash(realOtp, 10);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    const existingOTP = await prisma.oTPVerification.findUnique({ where: { identifier } });
    if (existingOTP && existingOTP.createdAt.getTime() > Date.now() - 20 * 1000) {
      const waitSecs = Math.ceil((existingOTP.createdAt.getTime() + 20 * 1000 - Date.now()) / 1000);
      return res.status(429).json({ error: `Please wait ${waitSecs} seconds before requesting another SMS OTP.` });
    }

    await prisma.oTPVerification.upsert({
      where: { identifier },
      update: {
        phoneNumber: identifier,
        otpHash,
        attempts: 0,
        expiresAt,
        createdAt: new Date()
      },
      create: {
        identifier,
        phoneNumber: identifier,
        otpHash,
        attempts: 0,
        expiresAt
      }
    });

    const smsResult = await sendMobileSMS(identifier, realOtp);

    if (!smsResult.success) {
      // Roll back the stored OTP record — do not claim success if delivery failed.
      await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
      return res.status(503).json({
        error: smsResult.message || 'Failed to send verification code. Please try again in a moment.'
      });
    }

    const isProd = process.env.NODE_ENV === 'production';
    const showCodeInResponse =
      smsResult.provider === 'DEV_FALLBACK' ||
      smsResult.provider === 'SYSTEM_OTP' ||
      (!isProd && process.env.ALLOW_OTP_CONSOLE === 'true');

    res.json({
      success: true,
      message: showCodeInResponse
        ? `Verification code: ${realOtp}`
        : `SMS verification code sent to ${identifier}. Valid for 5 minutes.`,
      provider: smsResult.provider,
      ...(showCodeInResponse && { devOtp: realOtp, otp: realOtp })
    });
  } catch (err: any) {
    console.error('[requestPhoneOTP] Error:', err.message);
    res.status(500).json({ error: 'Failed to send verification code. Please try again.' });
  }
};

/**
 * 3. Verify Mobile Phone OTP Endpoint
 */
export const verifyPhoneOTP = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { phoneNumber, otp, name, age, country, currency, firebaseToken } = req.body;
    const userAgent = (req.headers['user-agent'] as string) || 'Unknown Mobile Browser';
    const device = userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser';
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

    if (!phoneNumber || !otp) {
      return res.status(400).json({ error: 'Phone number and OTP code are required' });
    }

    const identifier = normalizePhone(phoneNumber);
    if (!identifier) {
      return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
    }

    // 1. Cryptographically verify Firebase Phone Auth ID token against Google's RS256 public certs
    let isFirebaseVerified = false;
    if (firebaseToken && typeof firebaseToken === 'string') {
      try {
        const verifiedFirebase = await verifyFirebaseIdToken(firebaseToken);
        if (verifiedFirebase.phoneNumber) {
          const tokenPhone = normalizePhone(verifiedFirebase.phoneNumber);
          if (tokenPhone === identifier) {
            isFirebaseVerified = true;
            console.log(`[AUTH:FIREBASE_PHONE] Cryptographically verified Firebase token for ${identifier}`);
          }
        }
      } catch (e: any) {
        console.warn('[AUTH:FIREBASE_PHONE] Token verification failed:', e.message);
      }
    }

    // 2. If not verified via Firebase, check DB-stored OTP
    if (!isFirebaseVerified) {
      const lockoutCheck = await checkOTPVerifyLockout(identifier);
      if (lockoutCheck.locked) {
        return res.status(429).json({ error: lockoutCheck.reason });
      }

      const otpRecord = await prisma.oTPVerification.findUnique({ where: { identifier } });

      if (!otpRecord) {
        return res.status(400).json({ error: 'No OTP request found for this phone number. Please request a new OTP.' });
      }

      if (otpRecord.expiresAt < new Date()) {
        await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
        return res.status(400).json({ error: 'OTP has expired after 5 minutes. Please request a new OTP.' });
      }

      if (otpRecord.attempts >= 5) {
        await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
        return res.status(429).json({ error: 'Maximum 5 verification attempts exceeded. Please request a new OTP.' });
      }

      const isValidOtp = await bcrypt.compare(otp, otpRecord.otpHash);
      if (!isValidOtp) {
        await prisma.oTPVerification.update({
          where: { identifier },
          data: { attempts: { increment: 1 } }
        });
        return res.status(400).json({ error: `Invalid OTP code. ${4 - otpRecord.attempts} attempts remaining.` });
      }

      await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
    }

    const currentUserId = req.user?.userId;
    let user;
    let household;
    let isNewRegistration = false;

    if (currentUserId) {
      // User is authenticated (e.g. from Onboarding modal or Profile), link phone number directly
      const existingWithPhone = await prisma.user.findFirst({
        where: { phoneNumber: { in: phoneLookupVariants(identifier) }, softDelete: false, NOT: { id: currentUserId } }
      });
      if (existingWithPhone) {
        return res.status(409).json({
          error: 'This phone number is already linked to another account.'
        });
      }

      user = await prisma.user.update({
        where: { id: currentUserId },
        data: {
          phoneNumber: identifier,
          isVerified: true,
          lastLogin: new Date()
        },
        include: { household: true }
      });
      household = user.household;
    } else {
      user = await prisma.user.findFirst({
        where: { phoneNumber: { in: phoneLookupVariants(identifier) }, softDelete: false },
        include: { household: true }
      });

      if (!user) {
        isNewRegistration = true;
        const inviteCode = 'HM-' + Math.random().toString(36).substring(2, 8).toUpperCase();
        household = await prisma.household.create({
          data: {
            name: name ? `${name}'s Home` : 'My Household',
            inviteCode
          }
        });

        await prisma.setting.create({
          data: {
            householdId: household.id,
            country: country || 'IN',
            currency: currency || 'INR',
            theme: 'dark'
          }
        });

        await prisma.dashboardConfig.create({
          data: {
            householdId: household.id,
            layout: JSON.stringify({ widgets: ['expenses', 'bills', 'groceries', 'appliances'] })
          }
        });

        user = await prisma.user.create({
          data: {
            name: name || 'Household Owner',
            phoneNumber: identifier,
            age: age ? parseInt(age, 10) : undefined,
            provider: 'PHONE',
            role: 'OWNER',
            householdId: household.id,
            isVerified: true,
            isActive: true,
            lastLogin: new Date()
          },
          include: { household: true }
        });
      } else {
        household = user.household;
        await prisma.user.update({
          where: { id: user.id },
          data: { lastLogin: new Date() }
        });
      }
    }

    const payload = {
      userId: user.id,
      email: user.email || undefined,
      phoneNumber: user.phoneNumber || undefined,
      role: user.role,
      householdId: user.householdId
    };

    const accessToken = generateAccessToken(payload);
    const refreshTokenStr = generateRefreshToken(payload);
    const hashedRefresh = await hashToken(refreshTokenStr);

    await prisma.refreshToken.create({
      data: {
        tokenHash: hashedRefresh,
        userId: user.id,
        device,
        ipAddress,
        userAgent,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    res.json({
      isNewRegistration,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber,
        age: user.age,
        provider: user.provider,
        avatar: user.avatar,
        role: user.role,
        householdId: user.householdId,
        isVerified: user.isVerified,
        isActive: user.isActive,
        lastLogin: user.lastLogin
      },
      household,
      accessToken,
      refreshToken: refreshTokenStr
    });
  } catch (err: any) {
    console.error('[verifyPhoneOTP] Error:', err.message);
    res.status(500).json({ error: 'Verification failed. Please try again.' });
  }
};

/**
 * 3.1 Send Email Verification OTP Endpoint
 */
export const requestEmailOTP = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { email } = req.body;
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'Valid email address is required' });

    const identifier = email.toLowerCase().trim();
    const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const abuseCheck = await checkOTPSendAbuse(ip, identifier);
    if (!abuseCheck.allowed) {
      return res.status(429).json({ error: abuseCheck.reason });
    }

    const realOtp = generateCryptographicOTP();
    const otpHash = await bcrypt.hash(realOtp, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    const existingOTP = await prisma.oTPVerification.findUnique({ where: { identifier } });
    if (existingOTP && existingOTP.createdAt.getTime() > Date.now() - 20 * 1000) {
      const waitSecs = Math.ceil((existingOTP.createdAt.getTime() + 20 * 1000 - Date.now()) / 1000);
      return res.status(429).json({ error: `Please wait ${waitSecs} seconds before requesting another Email OTP.` });
    }

    await prisma.oTPVerification.upsert({
      where: { identifier },
      update: {
        email: identifier,
        otpHash,
        attempts: 0,
        expiresAt,
        createdAt: new Date()
      },
      create: {
        identifier,
        email: identifier,
        otpHash,
        attempts: 0,
        expiresAt
      }
    });

    // Log OTP dispatch first (so OTP code is never in logs — only destination)
    const emailResult = await emailService.sendOTP(identifier, realOtp);

    if (!emailResult.success) {
      // Roll back the stored OTP record — do not claim success if delivery failed.
      await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
      return res.status(503).json({ error: 'Failed to send verification code. Please check your email configuration.' });
    }

    res.json({
      success: true,
      message: `Verification code sent to ${identifier}. Valid for 10 minutes.`,
    });
  } catch (err: any) {
    console.error('[requestEmailOTP] Error:', err.message);
    res.status(500).json({ error: 'Failed to send verification code. Please try again.' });
  }
};

/**
 * 3.2 Verify Email OTP Endpoint
 */
export const verifyEmailOTP = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { email, otp, name, age, country, currency } = req.body;
    const userAgent = (req.headers['user-agent'] as string) || 'Unknown Browser';
    const device = userAgent.includes('Mobile') ? 'Mobile Device' : 'Desktop Browser';
    const ipAddress = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

    if (!email || !otp) {
      return res.status(400).json({ error: 'Email and OTP code are required' });
    }

    const identifier = email.toLowerCase().trim();
    const lockoutCheck = await checkOTPVerifyLockout(identifier);
    if (lockoutCheck.locked) {
      return res.status(429).json({ error: lockoutCheck.reason });
    }

    const otpRecord = await prisma.oTPVerification.findUnique({ where: { identifier } });

    if (!otpRecord) {
      return res.status(400).json({ error: 'No OTP request found for this email. Please request a new OTP.' });
    }

    if (otpRecord.expiresAt < new Date()) {
      await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
      return res.status(400).json({ error: 'OTP has expired. Please request a new OTP.' });
    }

    if (otpRecord.attempts >= 5) {
      await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});
      return res.status(429).json({ error: 'Maximum 5 verification attempts exceeded. Please request a new OTP.' });
    }

    const isValidOtp = await bcrypt.compare(otp, otpRecord.otpHash);
    if (!isValidOtp) {
      await prisma.oTPVerification.update({
        where: { identifier },
        data: { attempts: { increment: 1 } }
      });
      return res.status(400).json({ error: `Invalid OTP code. ${4 - otpRecord.attempts} attempts remaining.` });
    }

    await prisma.oTPVerification.delete({ where: { identifier } }).catch(() => {});

    let user = await prisma.user.findFirst({
      where: { email: identifier, softDelete: false },
      include: { household: true }
    });

    let household;
    let isNewRegistration = false;

    if (!user) {
      isNewRegistration = true;
      const inviteCode = 'HM-' + Math.random().toString(36).substring(2, 8).toUpperCase();
      household = await prisma.household.create({
        data: {
          name: name ? `${name}'s Home` : 'My Household',
          inviteCode
        }
      });

      await prisma.setting.create({
        data: {
          householdId: household.id,
          country: country || 'IN',
          currency: currency || 'INR',
          theme: 'dark'
        }
      });

      await prisma.dashboardConfig.create({
        data: {
          householdId: household.id,
          layout: JSON.stringify({ widgets: ['expenses', 'bills', 'groceries', 'appliances'] })
        }
      });

      user = await prisma.user.create({
        data: {
          name: name || identifier.split('@')[0],
          email: identifier,
          age: age ? parseInt(age, 10) : undefined,
          provider: 'EMAIL',
          role: 'OWNER',
          householdId: household.id,
          isVerified: true,
          isActive: true,
          lastLogin: new Date()
        },
        include: { household: true }
      });
    } else {
      household = user.household;
      await prisma.user.update({
        where: { id: user.id },
        data: { lastLogin: new Date() }
      });
    }

    const payload = {
      userId: user.id,
      email: user.email || undefined,
      phoneNumber: user.phoneNumber || undefined,
      role: user.role,
      householdId: user.householdId
    };

    const accessToken = generateAccessToken(payload);
    const refreshTokenStr = generateRefreshToken(payload);
    const hashedRefresh = await hashToken(refreshTokenStr);

    await prisma.refreshToken.create({
      data: {
        tokenHash: hashedRefresh,
        userId: user.id,
        device,
        ipAddress,
        userAgent,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      }
    });

    res.json({
      isNewRegistration,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber,
        age: user.age,
        provider: user.provider,
        avatar: user.avatar,
        role: user.role,
        householdId: user.householdId,
        isVerified: user.isVerified,
        isActive: user.isActive,
        lastLogin: user.lastLogin
      },
      household,
      accessToken,
      refreshToken: refreshTokenStr
    });
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

/**
 * 4. Update Profile & Onboarding Data Endpoint
 * Body: { name, age, country, currency }
 */
export const updateProfile = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    const householdId = req.user?.householdId;
    if (!userId || !householdId) return res.status(401).json({ error: 'Unauthenticated' });

    const { name, age, email, phoneNumber, avatar, country, currency } = req.body;

    const currentUser = await prisma.user.findUnique({ where: { id: userId } });
    if (!currentUser) return res.status(404).json({ error: 'User not found' });

    if (email && email !== currentUser.email) {
      if (currentUser.provider === 'GOOGLE') {
        return res.status(400).json({ error: 'Email address cannot be changed on Google-authenticated accounts' });
      }
      const cleanNewEmail = String(email).toLowerCase().trim();
      const emailConflict = await prisma.user.findFirst({
        where: { email: cleanNewEmail, softDelete: false, NOT: { id: userId } }
      });
      if (emailConflict) {
        return res.status(409).json({ error: 'This email address is already registered to another account' });
      }
    }

    let sanitizedPhone = phoneNumber;
    if (phoneNumber !== undefined && phoneNumber !== null && String(phoneNumber).trim() !== '') {
      const normalized = normalizePhone(String(phoneNumber));
      const variants = normalized ? phoneLookupVariants(normalized) : [String(phoneNumber).trim()];
      const conflict = await prisma.user.findFirst({
        where: { phoneNumber: { in: variants }, softDelete: false, NOT: { id: userId } }
      });
      if (conflict) {
        return res.status(409).json({ error: 'This phone number is already linked to another account' });
      }
      sanitizedPhone = normalized || String(phoneNumber).trim();
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        name: name !== undefined ? name : undefined,
        age: age ? parseInt(age, 10) : undefined,
        email: email !== undefined ? String(email).toLowerCase().trim() : undefined,
        phoneNumber: sanitizedPhone !== undefined ? sanitizedPhone : undefined,
        avatar: avatar !== undefined ? avatar : undefined
      },
      include: { household: true }
    });

    invalidateAuthCache(userId);
    await redis.invalidatePattern(`*homemind:v1:auth-me:*:${userId}*`).catch(() => {});

    const requesterRole = req.user?.role;
    if ((country || currency) && (requesterRole === 'OWNER' || requesterRole === 'CO-OWNER' || requesterRole === 'ADMIN')) {
      let setting = await prisma.setting.findFirst({ where: { householdId, softDelete: false } });
      if (setting) {
        await prisma.setting.update({
          where: { id: setting.id },
          data: {
            country: country || setting.country,
            currency: currency || setting.currency
          }
        });
      }
    }

    res.json({
      success: true,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        phoneNumber: updatedUser.phoneNumber,
        age: updatedUser.age,
        avatar: updatedUser.avatar,
        provider: updatedUser.provider,
        role: updatedUser.role,
        householdId: updatedUser.householdId,
        lastLogin: updatedUser.lastLogin
      }
    });
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

// In-memory grace period cache for token rotation deduplication (RFC 6819)
// Allows concurrent requests from the same user session within 30 seconds to receive the newly rotated tokens
interface RotationGraceRecord {
  userId: string;
  accessToken: string;
  refreshToken: string;
  rotatedAt: number;
}
const recentTokenRotations = new Map<string, RotationGraceRecord>();

// Clean up stale rotation entries older than 60s
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of recentTokenRotations.entries()) {
    if (now - record.rotatedAt > 60000) {
      recentTokenRotations.delete(key);
    }
  }
}, 30000).unref();

/**
 * 5. Token Rotation Endpoint (RFC 6819 with Grace Period)
 */
export const refresh = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const refreshToken = req.body?.refreshToken || req.cookies?.refreshToken;
    if (!refreshToken) return res.status(400).json({ error: 'Refresh token required' });

    let decoded;
    try {
      decoded = verifyRefreshToken(refreshToken);
    } catch (err: any) {
      return res.status(403).json({ error: 'Expired or invalid refresh token' });
    }

    // 1. Check Grace Period Cache:
    // If this refresh token was rotated within the last 30 seconds (due to simultaneous requests or multiple tabs),
    // return the fresh token pair already generated rather than failing with 403 Revoked.
    const tokenSignature = refreshToken.split('.')[2] || refreshToken;
    const cachedRotation = recentTokenRotations.get(tokenSignature);
    if (cachedRotation && Date.now() - cachedRotation.rotatedAt < 30000) {
      console.log(`[AUTH] Token refresh deduplicated via grace cache for user: ${cachedRotation.userId}`);
      return res.json({
        accessToken: cachedRotation.accessToken,
        refreshToken: cachedRotation.refreshToken
      });
    }

    // 2. Validate user exists and is active
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId }
    });

    if (!user || user.softDelete || !user.isActive) {
      return res.status(401).json({ error: 'User account not found or disabled' });
    }

    // 3. Find active refresh token in DB
    const userTokens = await prisma.refreshToken.findMany({
      where: {
        userId: user.id,
        expiresAt: { gt: new Date() }
      }
    });

    let matchedTokenRecord = null;
    for (const record of userTokens) {
      const isMatch = await compareToken(refreshToken, record.tokenHash);
      if (isMatch) {
        matchedTokenRecord = record;
        break;
      }
    }

    if (!matchedTokenRecord) {
      return res.status(403).json({ error: 'Invalid or revoked refresh token' });
    }

    // 4. Generate new tokens preserving current role & household
    const payload = {
      userId: user.id,
      email: user.email || undefined,
      phoneNumber: user.phoneNumber || undefined,
      role: user.role,
      householdId: user.householdId || decoded.householdId || ''
    };

    const newAccessToken = generateAccessToken(payload);
    const newRefreshTokenStr = generateRefreshToken(payload);
    const newHashedRefresh = await hashToken(newRefreshTokenStr);

    // 5. Store rotation in grace period cache
    recentTokenRotations.set(tokenSignature, {
      userId: user.id,
      accessToken: newAccessToken,
      refreshToken: newRefreshTokenStr,
      rotatedAt: Date.now()
    });

    // 6. Atomically replace the token in DB
    await prisma.$transaction([
      prisma.refreshToken.delete({ where: { id: matchedTokenRecord.id } }),
      prisma.refreshToken.create({
        data: {
          tokenHash: newHashedRefresh,
          userId: user.id,
          device: matchedTokenRecord.device,
          ipAddress: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || matchedTokenRecord.ipAddress,
          userAgent: (req.headers['user-agent'] as string) || matchedTokenRecord.userAgent,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
        }
      })
    ]);

    // Optional environment-aware cookie support
    if (req.cookies?.refreshToken) {
      res.cookie('refreshToken', newRefreshTokenStr, {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: config.isProduction ? 'none' : 'lax',
        path: '/api/v1/auth',
        maxAge: 30 * 24 * 60 * 60 * 1000
      });
    }

    return res.json({
      accessToken: newAccessToken,
      refreshToken: newRefreshTokenStr
    });
  } catch (err: any) {
    console.error('[AUTH] Refresh endpoint exception:', err?.message || err);
    return res.status(500).json({ error: 'Internal error processing refresh' });
  }
};

/**
 * 6. Logout Single Device Session
 */
export const logout = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) {
      try {
        const decoded = verifyRefreshToken(refreshToken);
        const userTokens = await prisma.refreshToken.findMany({ where: { userId: decoded.userId } });

        for (const record of userTokens) {
          const isMatch = await compareToken(refreshToken, record.tokenHash);
          if (isMatch) {
            await prisma.refreshToken.delete({ where: { id: record.id } });
            break;
          }
        }
      } catch (e) {}
    }

    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

/**
 * 7. Logout All Device Sessions
 */
export const logoutAllDevices = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthenticated request' });

    await prisma.refreshToken.deleteMany({ where: { userId } });
    invalidateAuthCache(userId);
    await redis.invalidatePattern(`*homemind:v1:auth-me:*:${userId}*`).catch(() => {});

    await prisma.auditLog.create({
      data: {
        householdId: req.user?.householdId || '',
        action: 'LOGOUT_ALL',
        entity: 'User',
        details: 'User invalidated all active device refresh tokens',
        performedBy: userId
      }
    });

    res.json({ success: true, message: 'Successfully logged out from all active device sessions' });
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

/**
 * 8. Get Authenticated User Profile
 */
export const getMe = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthenticated' });

    const cacheKey = buildCacheKey('auth-me', req.user?.householdId || 'none', userId);
    const cached = await redis.get<any>(cacheKey).catch(() => null);
    if (cached) {
      return res.json(cached);
    }

    const [user, activeSessionsCount] = await Promise.all([
      prisma.user.findFirst({
        where: { id: userId, softDelete: false },
        include: {
          household: {
            include: {
              members: {
                where: { softDelete: false },
                select: { id: true, name: true, email: true, phoneNumber: true, age: true, role: true, avatar: true }
              }
            }
          }
        }
      }),
      prisma.refreshToken.count({
        where: { userId, expiresAt: { gt: new Date() } }
      })
    ]);

    if (!user) return res.status(404).json({ error: 'User not found' });

    const payload = {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phoneNumber: user.phoneNumber,
        age: user.age,
        provider: user.provider,
        avatar: user.avatar,
        role: user.role,
        householdId: user.householdId,
        isVerified: user.isVerified,
        isActive: user.isActive,
        lastLogin: user.lastLogin
      },
      household: user.household,
      activeSessionsCount
    };

    await redis.set(cacheKey, payload, 30).catch(() => {});
    res.json(payload);
  } catch (err: any) {
    console.error('[Auth] Error:', err.message);
    res.status(500).json({ error: 'An error occurred. Please try again.' });
  }
};

/**
 * 9. Get Detailed Active Sessions for User
 */
export const getActiveSessions = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthenticated' });

    const sessions = await prisma.refreshToken.findMany({
      where: { userId, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        device: true,
        ipAddress: true,
        userAgent: true,
        createdAt: true,
        expiresAt: true
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({ sessions, count: sessions.length });
  } catch (err: any) {
    console.error('[getActiveSessions] Error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve active sessions.' });
  }
};

/**
 * 10. Revoke a Specific Device Session
 */
export const revokeSession = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    const { sessionId } = req.params;
    if (!userId) return res.status(401).json({ error: 'Unauthenticated' });
    if (!sessionId) return res.status(400).json({ error: 'Session ID is required' });

    const deleted = await prisma.refreshToken.deleteMany({
      where: { id: sessionId, userId }
    });

    if (deleted.count === 0) {
      return res.status(404).json({ error: 'Session not found or already revoked' });
    }

    res.json({ success: true, message: 'Session revoked successfully' });
  } catch (err: any) {
    console.error('[revokeSession] Error:', err.message);
    res.status(500).json({ error: 'Failed to revoke session.' });
  }
};

/**
 * 11. Delete Account (Deactivate User & Safely Clean Credentials)
 */
export const deleteAccount = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    const householdId = req.user?.householdId;
    if (!userId || !householdId) return res.status(401).json({ error: 'Unauthenticated' });

    const user = await prisma.user.findUnique({
      where: { id: userId, softDelete: false }
    });
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Handle household ownership transfer if user is OWNER and other members exist
    if (user.role === 'OWNER') {
      const otherMembers = await prisma.user.findMany({
        where: { householdId, id: { not: userId }, softDelete: false },
        orderBy: { createdAt: 'asc' }
      });

      if (otherMembers.length > 0) {
        // Promote first active admin or member to OWNER so household remains operational
        const successor = otherMembers.find((m) => m.role === 'ADMIN') || otherMembers[0];
        await prisma.user.update({
          where: { id: successor.id },
          data: { role: 'OWNER' }
        });
      } else {
        // No other members in household: soft-delete the household
        await prisma.household.update({
          where: { id: householdId },
          data: { softDelete: true }
        });
      }
    }

    // Revoke all refresh tokens
    await prisma.refreshToken.deleteMany({ where: { userId } });
    invalidateAuthCache(userId);
    await redis.invalidatePattern(`*homemind:v1:auth-me:*:${userId}*`).catch(() => {});

    // Deactivate push notification device registrations
    await prisma.deviceRegistration.updateMany({
      where: { userId },
      data: { isActive: false },
    });

    // Revoke E2EE device identity keys
    await prisma.deviceKey.updateMany({
      where: { userId },
      data: { revokedAt: new Date() },
    });

    // Anonymize personal AI memories
    await prisma.aIMemory.deleteMany({ where: { userId } });

    // Soft delete the user and clear sensitive identifiers
    await prisma.user.update({
      where: { id: userId },
      data: {
        softDelete: true,
        isActive: false,
        name: 'Deleted User',
        email: null,
        phoneNumber: null,
        googleId: null,
        passwordHash: null
      }
    });

    // Record audit log
    await prisma.auditLog.create({
      data: {
        householdId,
        action: 'DELETE_ACCOUNT',
        entity: 'User',
        details: `User ${userId} deactivated their account and revoked all active credentials.`,
        performedBy: userId
      }
    });

    res.json({ success: true, message: 'Account successfully deactivated and deleted.' });
  } catch (err: any) {
    console.error('[deleteAccount] Error:', err.message);
    res.status(500).json({ error: 'Failed to delete account. Please try again.' });
  }
};

/**
 * 12. Export Personal Data (GDPR Art. 20 / DPDP Act Data Portability)
 */
export const exportPersonalData = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.userId;
    const householdId = req.user?.householdId;
    if (!userId || !householdId) return res.status(401).json({ error: 'Unauthenticated' });

    const role = req.user?.role;
    const canExportHouseholdFinance = canViewHouseholdFinancials(role);
    const isGuest = role === 'GUEST';

    const [user, household, tasks, expenses, bills, groceries, devices] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          name: true,
          email: true,
          phoneNumber: true,
          role: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      prisma.household.findUnique({
        where: { id: householdId },
        select: {
          id: true,
          name: true,
          createdAt: true,
        },
      }),
      prisma.task.findMany({
        where: canExportHouseholdFinance
          ? { householdId, softDelete: false }
          : { householdId, softDelete: false, OR: [{ assigneeId: userId }, { creatorId: userId }] },
        select: { id: true, title: true, priority: true, status: true, dueDate: true, createdAt: true },
      }),
      isGuest
        ? Promise.resolve([])
        : prisma.expense.findMany({
            where: canExportHouseholdFinance
              ? { householdId, softDelete: false }
              : { householdId, userId, softDelete: false },
            select: { id: true, title: true, amount: true, category: true, date: true, createdAt: true },
          }),
      canExportHouseholdFinance
        ? prisma.bill.findMany({
            where: { householdId, softDelete: false },
            select: { id: true, title: true, amount: true, category: true, dueDate: true, status: true },
          })
        : Promise.resolve([]),
      prisma.groceryItem.findMany({
        where: { householdId, softDelete: false },
        select: { id: true, name: true, quantity: true, unit: true, category: true, minThreshold: true },
      }),
      prisma.deviceRegistration.count({
        where: { userId, isActive: true },
      }),
    ]);

    if (!user) return res.status(404).json({ error: 'User record not found' });

    const archive = {
      archiveFormat: 'HomeMind Personal Data Export v1.0',
      exportedAt: new Date().toISOString(),
      governance: 'GDPR Article 20 / India DPDP Act Data Portability',
      user,
      household,
      summary: {
        totalTasks: tasks.length,
        totalExpenses: expenses.length,
        totalBills: bills.length,
        totalGroceries: groceries.length,
        activeRegisteredDevices: devices,
      },
      records: {
        tasks,
        expenses,
        bills,
        groceries,
      },
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="homemind-data-${userId}-${Date.now()}.json"`);
    res.json(archive);
  } catch (err: any) {
    console.error('[exportPersonalData] Error:', err.message);
    res.status(500).json({ error: 'Failed to generate personal data export.' });
  }
};

