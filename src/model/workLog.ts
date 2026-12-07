// model/workLog.ts
// Daily work log: "what I worked on today", written by the employee.
// An entry can point at a task, a project, or neither (general work).
// When it points at a task it also adds a time entry on that task, so the
// task's actual hours and the project's totals stay correct.
import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IWorkLog extends Document {
  _id: Types.ObjectId;
  employee: Types.ObjectId; // Employee who did the work
  user: Types.ObjectId | null; // User account that wrote it
  date: Date; // the work day (stored at 00:00 UTC of that calendar day)
  projectId: Types.ObjectId | null;
  taskId: Types.ObjectId | null;
  /** _id of the time entry this log created on the task, if any. */
  taskTimeEntryId: Types.ObjectId | null;
  hours: number;
  summary: string;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const workLogSchema = new Schema<IWorkLog>(
  {
    employee: { type: Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    date: { type: Date, required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null, index: true },
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', default: null, index: true },
    taskTimeEntryId: { type: Schema.Types.ObjectId, default: null },
    hours: { type: Number, required: true, min: 0.25, max: 24 },
    summary: { type: String, required: true, trim: true, minlength: 2, maxlength: 2000 },
    isDeleted: { type: Boolean, default: false },
  },
  { timestamps: true, toJSON: { virtuals: true, versionKey: false } }
);

workLogSchema.index({ employee: 1, date: -1 });
workLogSchema.index({ projectId: 1, date: -1 });

const WorkLog =
  (mongoose.models.WorkLog as mongoose.Model<IWorkLog>) ||
  mongoose.model<IWorkLog>('WorkLog', workLogSchema);

export default WorkLog;
