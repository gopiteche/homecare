/**
 * Create the first administrator (Super Admin) – works in every environment, including production,
 * where the development seed is disabled.
 *
 *   ADMIN_PASSWORD='a long passphrase' npm run create-admin -- --email owner@example.in --first Asha [--last Kumar] [--mobile +919000000000]
 *   Docker: docker compose exec -e ADMIN_PASSWORD='…' api node src/scripts/createAdmin.js --email owner@example.in --first Asha
 *
 * The password is read from the ADMIN_PASSWORD environment variable so it never appears in the
 * process list or shell history of other users. Refuses to run if an admin already exists
 * (add --add to create another Super Admin on purpose). Never changes an existing account.
 */
import { z } from 'zod';
import { connectDb, disconnectDb } from '../config/db.js';
import { User } from '../models/index.js';
import { hashPassword, passwordSchema } from '../routes/auth.js';
import { ROLES } from '../utils/constants.js';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

const USAGE = "Usage: ADMIN_PASSWORD='…' npm run create-admin -- --email owner@example.in --first Asha [--last Kumar] [--mobile +919000000000]";
if (!process.env.ADMIN_PASSWORD) fail(`Set the password in the ADMIN_PASSWORD environment variable.\n\n${USAGE}`);

const input = z
  .object({
    email: z.string().trim().toLowerCase().email('give a valid --email'),
    first: z.string().trim().min(1, 'give --first (first name)').max(60),
    last: z.string().trim().max(60).optional(),
    mobile: z.string().trim().regex(/^\+?\d{10,15}$/, '--mobile must be 10–15 digits, e.g. +919000000000').optional(),
    password: passwordSchema,
  })
  .safeParse({ email: arg('email'), first: arg('first'), last: arg('last'), mobile: arg('mobile'), password: process.env.ADMIN_PASSWORD });

if (!input.success) {
  fail(
    `Cannot create the admin:\n${input.error.issues.map((i) => `  - ${i.path[0] === 'password' ? 'ADMIN_PASSWORD' : `--${i.path[0]}`}: ${i.message}`).join('\n')}\n\n` +
      USAGE,
  );
}
const { email, first, last, mobile, password } = input.data;

await connectDb();
try {
  const admins = await User.countDocuments({ role: ROLES.ADMIN });
  if (admins && !process.argv.includes('--add')) {
    fail(`An administrator already exists (${admins}). Sign in and add team members in Admin › Team, or pass --add to create another Super Admin.`);
  }
  if (await User.exists({ $or: [{ email }, ...(mobile ? [{ mobile }] : [])] })) fail('A user with this email or mobile number already exists. Nothing was changed.');
  const user = await User.create({
    role: ROLES.ADMIN,
    adminRole: 'SUPER_ADMIN',
    email,
    ...(mobile ? { mobile } : {}),
    name: { first, ...(last ? { last } : {}) },
    status: 'ACTIVE',
    passwordHash: await hashPassword(password),
  });
  console.log(`Created Super Admin ${user.email}. Sign in to the admin portal with this email and the password you set.`);
} finally {
  await disconnectDb();
}
