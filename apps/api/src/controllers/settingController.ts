import { Response } from 'express';
import { prisma } from '../repositories/db';
import { AuthenticatedRequest } from '../middleware/auth';
import { redis, buildCacheKey } from '../infrastructure/redis/redisClient';

export const getSettings = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    if (!householdId) return res.status(401).json({ error: 'Unauthenticated' });

    const cacheKey = buildCacheKey('settings', householdId);
    const cached = await redis.get<any>(cacheKey).catch(() => null);
    if (cached) {
      return res.json(cached);
    }

    let settings = await prisma.setting.findFirst({
      where: { householdId, softDelete: false },
    });

    if (!settings) {
      settings = await prisma.setting.create({
        data: {
          householdId,
          country: 'IN',
          currency: 'INR',
          timeZone: 'Asia/Kolkata',
          theme: 'dark',
        },
      });
    }

    await redis.set(cacheKey, settings, 60).catch(() => {});
    res.json(settings);
  } catch (err: any) {
    console.error('[getSettings] Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch household settings.' });
  }
};

export const updateSettings = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const householdId = req.user?.householdId;
    if (!householdId) return res.status(401).json({ error: 'Unauthenticated' });

    const {
      country,
      currency,
      timeZone,
      dateFormat,
      unitSystem,
      theme,
      language,
      pushNotifications,
      emailAlerts,
      aiMemoryEnabled,
      proactiveAI,
    } = req.body;

    let settings = await prisma.setting.findFirst({
      where: { householdId, softDelete: false },
    });

    if (settings) {
      settings = await prisma.setting.update({
        where: { id: settings.id },
        data: {
          country: country ?? settings.country,
          currency: currency ?? settings.currency,
          timeZone: timeZone ?? settings.timeZone,
          dateFormat: dateFormat ?? settings.dateFormat,
          unitSystem: unitSystem ?? settings.unitSystem,
          theme: theme ?? settings.theme,
          language: language ?? settings.language,
          pushNotifications: pushNotifications ?? settings.pushNotifications,
          emailAlerts: emailAlerts ?? settings.emailAlerts,
          aiMemoryEnabled: aiMemoryEnabled ?? settings.aiMemoryEnabled,
          proactiveAI: proactiveAI ?? settings.proactiveAI,
        },
      });
    } else {
      settings = await prisma.setting.create({
        data: {
          householdId,
          country: country || 'IN',
          currency: currency || 'INR',
          timeZone: timeZone || 'Asia/Kolkata',
          dateFormat: dateFormat || 'DD/MM/YYYY',
          unitSystem: unitSystem || 'Metric',
          theme: theme || 'dark',
          language: language || 'English',
          pushNotifications: pushNotifications ?? true,
          emailAlerts: emailAlerts ?? true,
          aiMemoryEnabled: aiMemoryEnabled ?? true,
          proactiveAI: proactiveAI ?? true,
        },
      });
    }

    await redis.del(buildCacheKey('settings', householdId)).catch(() => {});
    res.json(settings);
  } catch (err: any) {
    console.error('[updateSettings] Error:', err.message);
    res.status(500).json({ error: 'Failed to update household settings.' });
  }
};
