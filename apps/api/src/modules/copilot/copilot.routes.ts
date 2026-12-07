import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth';
import { aiCopilotDistributedLimiter } from '../../infrastructure/rate-limit';
import { CopilotController } from './copilot.controller';

const router = Router();

router.use(authenticate);

router.post(
  '/action',
  authorize(['OWNER', 'CO-OWNER', 'ADMIN', 'MEMBER']),
  aiCopilotDistributedLimiter,
  CopilotController.processAction
);
router.post(
  '/confirm',
  authorize(['OWNER', 'CO-OWNER', 'ADMIN', 'MEMBER']),
  aiCopilotDistributedLimiter,
  CopilotController.confirmAction
);
router.get(
  '/history',
  authorize(['OWNER', 'CO-OWNER', 'ADMIN']),
  CopilotController.getActionHistory
);
router.get(
  '/status',
  authorize(['OWNER']),
  CopilotController.getStatus
);

export { router as copilotRouter };
