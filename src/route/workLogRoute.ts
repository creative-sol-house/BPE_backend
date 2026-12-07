// routes/workLogRoute.ts
// Daily work log + work calendar. Open to every signed-in user; the
// controller limits each person to tasks / projects they are linked to.
import { Router } from 'express';
import * as wl from '../controller/workLogController';
import { authenticate } from '../middleware/auth';

const router = Router();
router.use(authenticate);

router.get('/options', wl.getWorkLogOptions);
router.get('/me', wl.listMyWorkLogs);
router.get('/calendar', wl.getWorkCalendar);
router.get('/', wl.listWorkLogs);
router.post('/', wl.createWorkLog);
router.patch('/:id', wl.updateWorkLog);
router.delete('/:id', wl.deleteWorkLog);

export default router;
