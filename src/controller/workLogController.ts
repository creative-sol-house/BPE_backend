// controller/workLogController.ts
// Daily work log + personal work calendar.
//
// "Linked" means:
//   tasks    → assigned to me, assigned by me, created by me, or in a project I manage
//   projects → I am the project manager or a team member
// Employees can only log against, and only see on their calendar, what they
// are linked to. Main admins and people with the Projects/Tasks module can
// read everyone's logs and ask the calendar for scope=all.
import { Response } from 'express';
import mongoose, { Types } from 'mongoose';
import WorkLog from '../model/workLog';
import Task, { OPEN_TASK_STATUSES } from '../model/task';
import Project from '../model/project';
import Employee from '../model/employee';
import { AuthRequest } from '../middleware/auth';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(res: Response, status: number, message: string) {
  res.status(status).json({ success: false, message });
}

function dayToDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function parseRange(from: unknown, to: unknown, fallbackDays = 31) {
  const today = new Date().toISOString().slice(0, 10);
  const toDay = typeof to === 'string' && DAY_RE.test(to) ? to : today;
  let fromDay: string;
  if (typeof from === 'string' && DAY_RE.test(from)) fromDay = from;
  else {
    const d = dayToDate(toDay);
    d.setUTCDate(d.getUTCDate() - fallbackDays);
    fromDay = d.toISOString().slice(0, 10);
  }
  const start = dayToDate(fromDay);
  const end = dayToDate(toDay);
  end.setUTCDate(end.getUTCDate() + 1); // exclusive
  return { start, end, fromDay, toDay };
}

async function me(req: AuthRequest) {
  const userId = req.user?._id ? new Types.ObjectId(String(req.user._id)) : null;
  const emp = userId
    ? await Employee.findOne({ user: userId, isDeleted: false }).select('_id name').lean()
    : null;
  return { userId, employeeId: (emp?._id as Types.ObjectId) ?? null };
}

async function canSeeEveryone(req: AuthRequest): Promise<boolean> {
  if (!req.user) return false;
  if (req.user.isMainAdmin) return true;
  return (await req.user.can('projects', 'view')) || (await req.user.can('tasks', 'view'));
}

/** Projects I manage or am a team member of. */
async function myProjectIds(employeeId: Types.ObjectId | null, managedOnly = false) {
  if (!employeeId) return [] as Types.ObjectId[];
  const or: any[] = [{ projectManager: employeeId }];
  if (!managedOnly) or.push({ teamMembers: employeeId });
  const rows = await Project.find({ isDeleted: false, $or: or }).select('_id').lean();
  return rows.map((r) => r._id as Types.ObjectId);
}

/** Mongo filter for tasks I am linked to. */
async function linkedTaskFilter(ids: { userId: Types.ObjectId | null; employeeId: Types.ObjectId | null }) {
  const people = [ids.employeeId, ids.userId].filter(Boolean) as Types.ObjectId[];
  const managed = await myProjectIds(ids.employeeId, true);
  const or: any[] = [
    { assignedTo: { $in: people } },
    { assignedBy: { $in: people } },
    { createdBy: { $in: people } },
  ];
  if (managed.length) or.push({ projectId: { $in: managed } });
  return { isDeleted: false, $or: or };
}

function populateLog(q: any) {
  return q
    .populate('employee', 'name employeeId designation profileImage')
    .populate('projectId', 'projectId name status')
    .populate('taskId', 'taskId title status');
}

// ─── GET /worklogs/options ────────────────────────────────────────────────
// What I can pick when writing a log: my linked open tasks and projects.
export async function getWorkLogOptions(req: AuthRequest, res: Response): Promise<void> {
  try {
    const ids = await me(req);
    if (!ids.employeeId) return fail(res, 403, 'Your account has no employee record, so you cannot log work yet.');

    const [tasks, projects] = await Promise.all([
      Task.find({
        ...(await linkedTaskFilter(ids)),
        status: { $in: OPEN_TASK_STATUSES },
      })
        .select('taskId title status dueDate projectId priority')
        .populate('projectId', 'projectId name')
        .sort('dueDate')
        .limit(300)
        .lean(),
      Project.find({
        isDeleted: false,
        $or: [{ projectManager: ids.employeeId }, { teamMembers: ids.employeeId }],
      })
        .select('projectId name status deadline')
        .sort('name')
        .lean(),
    ]);

    res.json({ success: true, data: { tasks, projects } });
  } catch (err: any) {
    console.error('getWorkLogOptions error:', err);
    fail(res, 500, err.message);
  }
}

// ─── GET /worklogs/me?from&to ─────────────────────────────────────────────
export async function listMyWorkLogs(req: AuthRequest, res: Response): Promise<void> {
  try {
    const ids = await me(req);
    if (!ids.employeeId) return fail(res, 403, 'Your account has no employee record.');
    const { start, end, fromDay, toDay } = parseRange(req.query.from, req.query.to, 13);

    const logs = await populateLog(
      WorkLog.find({ employee: ids.employeeId, isDeleted: false, date: { $gte: start, $lt: end } }).sort(
        '-date -createdAt'
      )
    ).lean();

    const totalHours = logs.reduce((s: number, l: any) => s + (Number(l.hours) || 0), 0);
    res.json({ success: true, data: logs, meta: { from: fromDay, to: toDay, totalHours } });
  } catch (err: any) {
    console.error('listMyWorkLogs error:', err);
    fail(res, 500, err.message);
  }
}

// ─── GET /worklogs?projectId&employeeId&from&to ───────────────────────────
// Everyone's logs for admins / Projects or Tasks module; a project manager
// can read the logs of their own project.
export async function listWorkLogs(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { projectId, taskId, employeeId } = req.query;
    const { start, end, fromDay, toDay } = parseRange(req.query.from, req.query.to, 30);
    const filter: any = { isDeleted: false, date: { $gte: start, $lt: end } };

    for (const [k, v] of [
      ['projectId', projectId],
      ['taskId', taskId],
      ['employee', employeeId],
    ] as const) {
      if (v === undefined || v === '') continue;
      if (!mongoose.Types.ObjectId.isValid(String(v))) return fail(res, 400, `Invalid ${k}`);
      filter[k] = new Types.ObjectId(String(v));
    }

    if (!(await canSeeEveryone(req))) {
      const ids = await me(req);
      const managed = await myProjectIds(ids.employeeId, true);
      if (!filter.projectId || !managed.some((p) => String(p) === String(filter.projectId))) {
        return fail(res, 403, 'You can only see work logs of projects you manage.');
      }
    }

    const logs = await populateLog(WorkLog.find(filter).sort('-date -createdAt').limit(1000)).lean();
    const totalHours = logs.reduce((s: number, l: any) => s + (Number(l.hours) || 0), 0);
    res.json({ success: true, data: logs, meta: { from: fromDay, to: toDay, totalHours } });
  } catch (err: any) {
    console.error('listWorkLogs error:', err);
    fail(res, 500, err.message);
  }
}

/** Checks the task / project the user picked and returns the resolved ids. */
async function resolveTarget(
  ids: { userId: Types.ObjectId | null; employeeId: Types.ObjectId | null },
  isAdmin: boolean,
  taskId: unknown,
  projectId: unknown
): Promise<{ ok: true; task: any | null; projectId: Types.ObjectId | null } | { ok: false; status: number; error: string }> {
  if (taskId) {
    if (!mongoose.Types.ObjectId.isValid(String(taskId))) return { ok: false, status: 400, error: 'Invalid task' };
    const filter: any = isAdmin
      ? { _id: taskId, isDeleted: false }
      : { $and: [{ _id: taskId }, await linkedTaskFilter(ids)] };
    const task = await Task.findOne(filter);
    if (!task) return { ok: false, status: 403, error: 'You can only log work on tasks you are linked to.' };
    return { ok: true, task, projectId: (task.projectId as Types.ObjectId) ?? null };
  }
  if (projectId) {
    if (!mongoose.Types.ObjectId.isValid(String(projectId))) return { ok: false, status: 400, error: 'Invalid project' };
    const filter: any = { _id: projectId, isDeleted: false };
    if (!isAdmin) filter.$or = [{ projectManager: ids.employeeId }, { teamMembers: ids.employeeId }];
    const p = await Project.findOne(filter).select('_id').lean();
    if (!p) return { ok: false, status: 403, error: 'You can only log work on projects you are part of.' };
    return { ok: true, task: null, projectId: p._id as Types.ObjectId };
  }
  return { ok: true, task: null, projectId: null };
}

function validateBody(body: any, partial = false) {
  const out: { date?: Date; hours?: number; summary?: string } = {};
  if (!partial || body.date !== undefined) {
    const day = String(body.date ?? '');
    if (!DAY_RE.test(day)) return { error: 'date must be YYYY-MM-DD' };
    const d = dayToDate(day);
    const limit = new Date();
    limit.setUTCDate(limit.getUTCDate() + 1);
    if (d > limit) return { error: 'You cannot log work for a future day' };
    out.date = d;
  }
  if (!partial || body.hours !== undefined) {
    const h = Number(body.hours);
    if (!Number.isFinite(h) || h < 0.25 || h > 24) return { error: 'hours must be between 0.25 and 24' };
    out.hours = Math.round(h * 100) / 100;
  }
  if (!partial || body.summary !== undefined) {
    const s = String(body.summary ?? '').trim();
    if (s.length < 2) return { error: 'Please describe what you worked on' };
    out.summary = s.slice(0, 2000);
  }
  return { value: out };
}

// ─── POST /worklogs ───────────────────────────────────────────────────────
export async function createWorkLog(req: AuthRequest, res: Response): Promise<void> {
  try {
    const ids = await me(req);
    if (!ids.employeeId) return fail(res, 403, 'Your account has no employee record, so you cannot log work yet.');

    const v = validateBody(req.body);
    if ('error' in v) return fail(res, 400, v.error as string);
    const { date, hours, summary } = v.value!;

    const target = await resolveTarget(ids, !!req.user?.isMainAdmin, req.body.taskId, req.body.projectId);
    if (!target.ok) return fail(res, target.status, target.error);

    let taskTimeEntryId: Types.ObjectId | null = null;
    if (target.task) {
      await target.task.logTime(hours!, { note: summary!.slice(0, 1000), loggedBy: ids.employeeId, workDate: date });
      const last = target.task.timeEntries[target.task.timeEntries.length - 1];
      taskTimeEntryId = last?._id ?? null;
    }

    const log = await WorkLog.create({
      employee: ids.employeeId,
      user: ids.userId,
      date,
      hours,
      summary,
      taskId: target.task?._id ?? null,
      projectId: target.projectId,
      taskTimeEntryId,
    });

    const fresh = await populateLog(WorkLog.findById(log._id)).lean();
    res.status(201).json({ success: true, message: 'Work logged', data: fresh });
  } catch (err: any) {
    console.error('createWorkLog error:', err);
    fail(res, err?.name === 'ValidationError' ? 400 : 500, err.message);
  }
}

/** Keep the task's time entry in step with the log (or remove it). */
async function syncTaskEntry(log: any, remove: boolean) {
  if (!log.taskId || !log.taskTimeEntryId) return;
  const task = await Task.findById(log.taskId);
  if (!task) return;
  const entry: any = (task.timeEntries as any).id?.(log.taskTimeEntryId);
  if (!entry) return;
  if (remove) {
    entry.deleteOne();
  } else {
    entry.hours = log.hours;
    entry.note = String(log.summary).slice(0, 1000);
    entry.workDate = log.date;
  }
  task.markModified('timeEntries');
  await task.save(); // pre-save recomputes actualHours, post-save updates the project
}

async function loadOwnLog(req: AuthRequest, res: Response) {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(String(id))) {
    fail(res, 400, 'Invalid work log id');
    return null;
  }
  const log = await WorkLog.findOne({ _id: id, isDeleted: false });
  if (!log) {
    fail(res, 404, 'Work log not found');
    return null;
  }
  const ids = await me(req);
  const mine = ids.employeeId && String(log.employee) === String(ids.employeeId);
  if (!mine && !req.user?.isMainAdmin) {
    fail(res, 403, 'You can only change your own work log');
    return null;
  }
  return log;
}

// ─── PATCH /worklogs/:id ──────────────────────────────────────────────────
export async function updateWorkLog(req: AuthRequest, res: Response): Promise<void> {
  try {
    const log = await loadOwnLog(req, res);
    if (!log) return;
    const v = validateBody(req.body, true);
    if ('error' in v) return fail(res, 400, v.error as string);
    Object.assign(log, v.value);
    await log.save();
    await syncTaskEntry(log, false);
    const fresh = await populateLog(WorkLog.findById(log._id)).lean();
    res.json({ success: true, message: 'Work log updated', data: fresh });
  } catch (err: any) {
    console.error('updateWorkLog error:', err);
    fail(res, 500, err.message);
  }
}

// ─── DELETE /worklogs/:id ─────────────────────────────────────────────────
export async function deleteWorkLog(req: AuthRequest, res: Response): Promise<void> {
  try {
    const log = await loadOwnLog(req, res);
    if (!log) return;
    log.isDeleted = true;
    await log.save();
    await syncTaskEntry(log, true);
    res.json({ success: true, message: 'Work log removed' });
  } catch (err: any) {
    console.error('deleteWorkLog error:', err);
    fail(res, 500, err.message);
  }
}

// ─── GET /worklogs/calendar?from&to&scope=mine|all ────────────────────────
// Deadlines (tasks, projects, milestones) and my logged hours per day.
export async function getWorkCalendar(req: AuthRequest, res: Response): Promise<void> {
  try {
    const ids = await me(req);
    const { start, end, fromDay, toDay } = parseRange(req.query.from, req.query.to, 31);
    const all = req.query.scope === 'all' && (await canSeeEveryone(req));
    if (!all && !ids.employeeId) {
      return fail(res, 403, 'Your account has no employee record.');
    }

    const inRange = { $gte: start, $lt: end };
    const taskBase: any = all ? { isDeleted: false } : await linkedTaskFilter(ids);
    const projectBase: any = all
      ? { isDeleted: false }
      : { isDeleted: false, $or: [{ projectManager: ids.employeeId }, { teamMembers: ids.employeeId }] };

    const [tasks, projects, milestoneProjects, logs] = await Promise.all([
      Task.find({ $and: [taskBase, { $or: [{ dueDate: inRange }, { startDate: inRange }] }] })
        .select('taskId title status priority dueDate startDate projectId assignedTo')
        .populate('projectId', 'projectId name')
        .populate('assignedTo', 'name')
        .limit(1000)
        .lean(),
      Project.find({ $and: [projectBase, { $or: [{ deadline: inRange }, { startDate: inRange }] }] })
        .select('projectId name status deadline startDate progress')
        .lean(),
      Project.find({ $and: [projectBase, { 'milestones.dueDate': inRange }] })
        .select('projectId name milestones')
        .lean(),
      ids.employeeId
        ? WorkLog.aggregate([
            { $match: { employee: ids.employeeId, isDeleted: false, date: inRange } },
            { $group: { _id: '$date', hours: { $sum: '$hours' }, entries: { $sum: 1 } } },
          ])
        : Promise.resolve([]),
    ]);

    const milestones: any[] = [];
    for (const p of milestoneProjects as any[]) {
      for (const m of p.milestones ?? []) {
        if (!m?.dueDate) continue;
        const d = new Date(m.dueDate);
        if (d >= start && d < end) {
          milestones.push({
            _id: m._id,
            title: m.title,
            dueDate: m.dueDate,
            status: m.status,
            project: { _id: p._id, projectId: p.projectId, name: p.name },
          });
        }
      }
    }

    res.json({
      success: true,
      data: {
        from: fromDay,
        to: toDay,
        scope: all ? 'all' : 'mine',
        tasks,
        projects,
        milestones,
        logs: (logs as any[]).map((l) => ({
          date: new Date(l._id).toISOString().slice(0, 10),
          hours: Math.round(l.hours * 100) / 100,
          entries: l.entries,
        })),
      },
    });
  } catch (err: any) {
    console.error('getWorkCalendar error:', err);
    fail(res, 500, err.message);
  }
}
