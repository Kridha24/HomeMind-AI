import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { objectStorage, LocalStorageProvider } from './objectStorageService';
import { AuthenticatedRequest, authorize } from '../../middleware/auth';

const router = Router();
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB hard cap enforced during streaming

function isSafeTenantObjectKey(objectKey: string, householdId: string): boolean {
  if (!objectKey || objectKey.includes('\0') || objectKey.includes('\\')) return false;
  // Reject any path traversal segments
  const segments = objectKey.split('/');
  if (segments.some((s) => s === '..' || s === '.' || s === '')) return false;
  const normalized = path.posix.normalize(objectKey);
  return normalized.startsWith(`household/${householdId}/`);
}

// ==========================================
// SIGNED OBJECT STORAGE API ENDPOINTS
// ==========================================

/**
 * 1. Request Signed Upload URL
 * Body: { fileName, contentType, fileSizeBytes, category }
 */
router.post('/upload-url', authorize(['OWNER', 'CO-OWNER', 'ADMIN', 'MEMBER']), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { fileName, contentType, fileSizeBytes, category } = req.body;
    const householdId = req.user?.householdId;
    const userId = req.user?.userId;

    if (!householdId || !userId) {
      return res.status(401).json({ error: 'Authenticated household context required' });
    }

    if (!fileName || !contentType || !fileSizeBytes || !category) {
      return res.status(400).json({
        error: 'Missing required parameters: fileName, contentType, fileSizeBytes, category',
      });
    }

    const descriptor = await objectStorage.requestUploadUrl({
      householdId,
      userId,
      category,
      fileName,
      contentType,
      fileSizeBytes: Number(fileSizeBytes),
    });

    res.json({
      success: true,
      uploadUrl: descriptor.uploadUrl,
      method: descriptor.method,
      headers: descriptor.headers,
      objectKey: descriptor.objectKey,
      expiresInSec: descriptor.expiresInSec,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * 2. Request Signed Download URL
 * Query: ?objectKey=...
 */
router.get('/download-url', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const objectKey = req.query.objectKey as string;
    const householdId = req.user?.householdId;

    if (!objectKey) {
      return res.status(400).json({ error: 'Query parameter objectKey is required' });
    }

    // Strict Tenant Isolation + Path Traversal check
    if (!householdId || !isSafeTenantObjectKey(objectKey, householdId)) {
      return res.status(403).json({ error: 'Access forbidden: unauthorized or invalid object key' });
    }

    const downloadUrl = await objectStorage.getDownloadUrl(objectKey);
    res.json({ success: true, downloadUrl });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ==========================================
// LOCAL DEVELOPMENT UPLOAD / DOWNLOAD ENDPOINTS
// Used when operating with LocalStorageProvider
// ==========================================

router.put('/local-upload', (req: Request, res: Response) => {
  const provider = objectStorage.getProvider();
  if (!(provider instanceof LocalStorageProvider)) {
    return res.status(400).json({ error: 'Local upload endpoint inactive in cloud mode' });
  }

  const key = req.query.key as string;
  const expires = parseInt(req.query.expires as string, 10);
  const sig = req.query.sig as string;

  if (!key || !expires || !sig || !provider.verifySignature(key, expires, sig, 'upload')) {
    return res.status(403).json({ error: 'Invalid or expired upload signature' });
  }

  let targetPath: string;
  try {
    targetPath = provider.getFilePath(key);
  } catch {
    return res.status(403).json({ error: 'Invalid object key path' });
  }

  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const writeStream = fs.createWriteStream(targetPath);
  let receivedBytes = 0;
  let aborted = false;

  req.on('data', (chunk: Buffer) => {
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_UPLOAD_BYTES && !aborted) {
      aborted = true;
      req.unpipe(writeStream);
      writeStream.destroy();
      fs.unlink(targetPath, () => {});
      if (!res.headersSent) {
        res.status(413).json({ error: 'Payload exceeds 10MB maximum file size limit' });
      }
    }
  });

  req.pipe(writeStream);

  writeStream.on('finish', () => {
    if (!aborted && !res.headersSent) {
      res.status(200).json({ success: true, key, size: receivedBytes });
    }
  });

  writeStream.on('error', () => {
    if (!aborted && !res.headersSent) {
      res.status(500).json({ error: 'Failed to store uploaded file' });
    }
  });
});

router.get('/local-download', (req: Request, res: Response) => {
  const provider = objectStorage.getProvider();
  if (!(provider instanceof LocalStorageProvider)) {
    return res.status(400).json({ error: 'Local download endpoint inactive in cloud mode' });
  }

  const key = req.query.key as string;
  const expires = parseInt(req.query.expires as string, 10);
  const sig = req.query.sig as string;

  if (!key || !expires || !sig || !provider.verifySignature(key, expires, sig, 'download')) {
    return res.status(403).json({ error: 'Invalid or expired download signature' });
  }

  let targetPath: string;
  try {
    targetPath = provider.getFilePath(key);
  } catch {
    return res.status(403).json({ error: 'Invalid object key path' });
  }

  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  const safeFilename = path.basename(targetPath).replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  res.sendFile(targetPath);
});

export default router;
