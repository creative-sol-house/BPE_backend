// route/pushRoute.ts
import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as push from '../controller/pushController';

const router = Router();

router.get('/public-key', push.getPublicKey);
router.get('/tick', push.tick);
router.post('/tick', push.tick);

router.post('/subscribe', authenticate, push.subscribe);
router.post('/unsubscribe', authenticate, push.unsubscribe);
router.post('/test', authenticate, push.sendTest);

export default router;
