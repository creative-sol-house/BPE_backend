// route/notificationRoute.ts
import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as ctrl from '../controller/notificationController';

const router = Router();
router.use(authenticate);

router.get('/', ctrl.listMine);
router.post('/read-all', ctrl.markAllRead);
router.post('/:id/read', ctrl.markRead);

export default router;
