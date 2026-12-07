// model/User.ts
import mongoose, { Document, Schema, Types, Model } from 'mongoose';

import { DEPARTMENTS, Department, DESIGNATION_MAX_LENGTH } from './constants';
import bcrypt from 'bcryptjs';
import { deleteImage } from '../middleware/uploads';
import { clearAuthUserCache } from '../utils/authUserCache';

export type Gender = 'male' | 'female';
export type PermissionAction = 'view' | 'add' | 'edit' | 'delete';
export const ALL_ACTIONS: PermissionAction[] = ['view', 'add', 'edit', 'delete'];

/**
 * Module keys an admin can grant. Access is per MODULE only: a user who has a
 * module can do everything inside it (view, add, edit, delete).
 */
export const ACCESS_MODULES = [
  'dashboard',
  'users',
  'employees',
  'attendance',
  'leaves',
  'requests',
  'loans',
  'payroll',
  'holidays',
  'leads',
  'clients',
  'proposals',
  'services',
  'projects',
  'tasks',
  'providers',
  'accounting',
] as const;

/** Old module keys folded into the module the backend actually checks. */
const LEGACY_MODULE_ALIASES: Record<string, string | null> = {
  roles: null, // Role module removed
  // These keys were never checked by the API, so they granted nothing; drop them
  // rather than widen anyone's access.
  'attendance-session': null,
  'bank-accounts': null,
  reports: null,
};

/**
 * Turns whatever the client sent (module strings or {module, actions}
 * objects) into a clean list: one entry per known module, all actions.
 */
export function normalizeModuleAccess(input: unknown): IUserPermission[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const raw of input) {
    let key = typeof raw === 'string' ? raw : (raw as any)?.module;
    if (typeof key !== 'string') continue;
    key = key.trim().toLowerCase();
    // An old entry with zero actions granted nothing — keep it that way.
    if (typeof raw === 'object' && Array.isArray((raw as any).actions) && (raw as any).actions.length === 0) continue;
    if (key in LEGACY_MODULE_ALIASES) {
      const mapped = LEGACY_MODULE_ALIASES[key];
      if (!mapped) continue;
      key = mapped;
    }
    if ((ACCESS_MODULES as readonly string[]).includes(key)) out.add(key);
  }
  return [...out].map((module) => ({ module, actions: [...ALL_ACTIONS] }));
}
export type UserStatus = 'pending' | 'active' | 'blocked' | 'rejected';

// ─── Sub-documents ────────────────────────────────────────────────────────
export interface IProfileImage {
  url: string;
  publicId: string;
}

export interface IEmergencyContact {
  name: string;
  phoneNo: string;
  relation?: string;
}

export interface IUserPermission {
  module: string;
  actions: PermissionAction[];
}

// ─── User Document ────────────────────────────────────────────────────────
export interface IUser extends Document {
  _id: Types.ObjectId;

  name: string;
  username: string;
  email: string;
  password: string;

  department: Department | '';

  isMainAdmin: boolean;
  isActive: boolean;
  status: UserStatus;
  isEmailVerified: boolean;
  createdBy: Types.ObjectId | null;

  permissions: IUserPermission[];
  permissionMode: 'extend' | 'override' | 'replace';

  dob: Date;
  gender: Gender;
  cnic: string;
  phoneNo: string;
  profileImage?: IProfileImage | null;

  designation: string;
  dateOfJoining: Date;
  employeeId?: string;
  isEmployee: boolean;

  address?: string;
  emergencyContact?: IEmergencyContact;
  lastLoginAt?: Date;

  /** Admin-assigned daily break allowance (minutes). Mirrors Employee. */
  breakAllowanceMin?: number;

  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;

  comparePassword(candidate: string): Promise<boolean>;
  getEffectivePermissions(): Promise<IUserPermission[]>;
  can(module: string, action: PermissionAction): Promise<boolean>;
}

// ─── User Model (statics) ─────────────────────────────────────────────────
export interface IUserModel extends Model<IUser> {
  findByCredentials(identifier: string): Promise<IUser | null>;
}

// ─── Sub-Schemas ──────────────────────────────────────────────────────────
const profileImageSchema = new Schema<IProfileImage>(
  {
    url: { type: String, required: true, trim: true },
    publicId: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const emergencyContactSchema = new Schema<IEmergencyContact>(
  {
    name: { type: String, trim: true },
    phoneNo: { type: String, trim: true },
    relation: { type: String, trim: true },
  },
  { _id: false }
);

const userPermissionSchema = new Schema<IUserPermission>(
  {
    module: {
      type: String,
      required: [true, 'Module name is required'],
      trim: true,
      lowercase: true,
    },
    actions: {
      type: [String],
      enum: ['view', 'add', 'edit', 'delete'],
      default: [],
      validate: {
        validator: (arr: string[]) => new Set(arr).size === arr.length,
        message: 'Duplicate actions are not allowed in a permission entry',
      },
    },
  },
  { _id: false }
);

// ─── User Schema ──────────────────────────────────────────────────────────
const userSchema = new Schema<IUser, IUserModel>(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    username: {
      type: String,
      required: [true, 'Username is required'],
      unique: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 30,
      match: [/^[a-z0-9._]+$/, 'Invalid username format'],
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, 'Invalid email format'],
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: 6,
      select: false,
    },

    // ── Department (fixed enum) ──────────────────────────────────────────
    department: {
      type: String,
      enum: [...DEPARTMENTS, ''],
      default: '',
      trim: true,
      lowercase: true,
    },

    isMainAdmin: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    status: {
      type: String,
      enum: ['pending', 'active', 'blocked', 'rejected'],
      default: 'pending',
    },
    isEmailVerified: { type: Boolean, default: false },

    permissions: { type: [userPermissionSchema], default: [] },
    permissionMode: {
      type: String,
      enum: ['extend', 'override', 'replace'],
      default: 'override',
    },

    dob: {
      type: Date,
      required: true,
      validate: {
        validator: (v: Date) => v < new Date(),
        message: 'DOB cannot be future',
      },
    },
    gender: { type: String, enum: ['male', 'female'], required: true },
    cnic: {
      type: String,
      required: true,
      unique: true,
      match: [/^\d{5}-\d{7}-\d{1}$/, 'Invalid CNIC'],
    },
    phoneNo: {
      type: String,
      required: true,
      match: [/^\+?\d{10,15}$/, 'Invalid phone number'],
    },
    profileImage: { type: profileImageSchema, default: null },

    // ── Designation (free text) ──────────────────────────────────────────
    designation: {
      type: String,
      required: true,
      trim: true,
      maxlength: DESIGNATION_MAX_LENGTH,
    },
    dateOfJoining: {
      type: Date,
      required: true,
      validate: {
        validator: (v: Date) => v <= new Date(),
        message: 'DOJ cannot be future',
      },
    },
    employeeId: { type: String, trim: true, sparse: true, unique: true },

    isEmployee: { type: Boolean, default: true },

    address: { type: String, trim: true, maxlength: 250 },
    emergencyContact: { type: emergencyContactSchema, default: undefined },
    lastLoginAt: { type: Date },

    // Admin-assigned daily break allowance in minutes (mirrors Employee)
    breakAllowanceMin: { type: Number, default: 60, min: 0, max: 480 },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    isDeleted: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      versionKey: false,
      transform: (_doc, ret) => {
        delete (ret as any).password;
        return ret;
      },
    },
    toObject: {
      virtuals: true,
      versionKey: false,
      transform: (_doc, ret) => {
        delete (ret as any).password;
        return ret;
      },
    },
  }
);

// ─── Indexes ──────────────────────────────────────────────────────────────
userSchema.index({ department: 1, isActive: 1 });
userSchema.index({ isDeleted: 1 });
userSchema.index({ status: 1 });
userSchema.index({ 'permissions.module': 1 });

// ─── Hooks ────────────────────────────────────────────────────────────────
// Any write to a user drops the sign-in cache used by `authenticate`, so a
// block, deactivation or permission change takes effect on the next request.
userSchema.post('save', () => clearAuthUserCache());
userSchema.post(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'findOneAndReplace',
    'findOneAndDelete',
    'replaceOne',
    'deleteOne',
    'deleteMany',
  ],
  () => clearAuthUserCache()
);
userSchema.post('insertMany', () => clearAuthUserCache());

userSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  // Skip re-hashing if the password is already a bcrypt hash
  // (needed when transferring from PendingUser where it was already hashed)
  if (this.password.startsWith('$2a$') || this.password.startsWith('$2b$')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

userSchema.pre('validate', function () {
  if (this.employeeId === '' || this.employeeId === null) this.employeeId = undefined;
  // Module access: always stored as one full-access entry per module.
  if (this.isModified('permissions')) {
    this.permissions = normalizeModuleAccess(this.permissions) as any;
  }
});

userSchema.pre('save', async function () {
  if (!this.isModified('profileImage')) return;
  const oldImage = (this as any)._originalProfileImage as IProfileImage | null | undefined;
  const newPublicId = this.profileImage?.publicId;
  if (oldImage?.publicId && oldImage.publicId !== newPublicId) {
    try {
      await deleteImage(oldImage.publicId);
    } catch (err) {
      console.warn(`Failed to delete old image ${oldImage.publicId}:`, err);
    }
  }
});

userSchema.post('init', function (doc: any) {
  doc._originalProfileImage = doc.profileImage
    ? { url: doc.profileImage.url, publicId: doc.profileImage.publicId }
    : null;
});

userSchema.pre('findOneAndDelete', async function () {
  const doc = await this.model
    .findOne(this.getFilter())
    .select('profileImage _id');

  if (doc?.profileImage?.publicId) {
    try {
      await deleteImage(doc.profileImage.publicId);
    } catch (err) {
      console.warn('Failed to delete profile image:', err);
    }
  }

  // Remove linked employee record
  if (doc?._id) {
    try {
      const Employee = mongoose.model('Employee');
      await Employee.deleteOne({ user: doc._id });
    } catch (err) {
      console.warn('Failed to delete employee record:', err);
    }
  }
});

// ─── Keep Employee record in sync with User ──────────────────────────────
userSchema.post('save', async function (doc) {
  try {
    const Employee = mongoose.model('Employee');

    // Not an employee → mark the record deleted (don't hard-delete, keeps history)
    if (doc.isDeleted || !doc.isEmployee) {
      await Employee.updateOne(
        { user: doc._id },
        { $set: { isDeleted: true, isActive: false } }
      );
      return;
    }

    const payload = {
      name: doc.name,
      email: doc.email,
      phoneNo: doc.phoneNo,
      cnic: doc.cnic,
      designation: doc.designation,
      department: doc.department,
      dateOfJoining: doc.dateOfJoining,
      gender: doc.gender,
      dob: doc.dob,
      address: doc.address,
      emergencyContact: doc.emergencyContact ?? undefined,
      profileImage: doc.profileImage ?? null,
      // Break allowance is kept identical on User and Employee.
      breakAllowanceMin:
        typeof doc.breakAllowanceMin === 'number' ? doc.breakAllowanceMin : 60,
      isActive: doc.isActive && doc.status === 'active',
      isDeleted: false,
    };

    const existing = await Employee.findOne({ user: doc._id });

    if (existing) {
      await Employee.updateOne({ _id: existing._id }, { $set: payload });
      return;
    }

    await new Employee({
      user: doc._id,
      ...payload,
    }).save();

  } catch (err) {
    console.error(`Employee sync failed for user ${doc._id}:`, err);
  }
});

// ─── Methods ──────────────────────────────────────────────────────────────
userSchema.methods.comparePassword = function (candidate: string) {
  if (!this.password) throw new Error('Use .select("+password") first.');
  return bcrypt.compare(candidate, this.password);
};

/**
 * Effective permissions are now sourced ONLY from the user's own
 * `permissions` array — roles have been removed from the system.
 * `isMainAdmin` still short-circuits to full wildcard access.
 * `permissionMode` is kept on the document for backward compatibility
 * but no longer affects the result.
 */
userSchema.methods.getEffectivePermissions = async function (): Promise<IUserPermission[]> {
  if (this.isMainAdmin) {
    return [{ module: '*', actions: [...ALL_ACTIONS] }];
  }
  return normalizeModuleAccess(this.permissions || []);
};

/**
 * Module-level access. The action argument is kept so existing callers keep
 * working, but it no longer narrows anything: having the module = full access.
 */
userSchema.methods.can = async function (
  moduleName: string,
  _action: PermissionAction
): Promise<boolean> {
  if (this.isMainAdmin) return true;
  if (!this.isActive) return false;
  if (this.status !== 'active') return false;

  const module = moduleName.toLowerCase();
  const perms = await this.getEffectivePermissions();
  return perms.some((p: { module: string }) => p.module === '*' || p.module === module);
};

// ─── Statics ──────────────────────────────────────────────────────────────
userSchema.statics.findByCredentials = function (identifier: string) {
  return this.findOne({
    $or: [
      { email: identifier.toLowerCase() },
      { username: identifier.toLowerCase() },
    ],
    isDeleted: false,
  }).select('+password');
};

const User =
  (mongoose.models.User as IUserModel) ||
  mongoose.model<IUser, IUserModel>('User', userSchema);

export default User;