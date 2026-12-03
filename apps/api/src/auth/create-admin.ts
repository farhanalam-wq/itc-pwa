import { MongoClient } from 'mongodb';
import { readMongoConfig } from '../services/storage/config';
import { MongoAdminAuthService } from './admin-auth';

const [email, name] = Bun.argv.slice(2);
const displayName = name?.trim();
if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !displayName || displayName.length > 120 || process.stdin.isTTY) {
  console.error('Usage: pipe a password to create-admin.ts <email> <display name>');
  process.exit(1);
}

const password = (await Bun.stdin.text()).replace(/\r?\n$/, '');
if (password.length < 12 || password.length > 128) {
  console.error('The administrator password must be 12 to 128 characters.');
  process.exit(1);
}

const config = readMongoConfig();
if (!config) {
  console.error('MONGODB_URI is required. Use the same MongoDB settings as the deployed API.');
  process.exit(1);
}

const client = new MongoClient(config.uri, { serverSelectionTimeoutMS: 10_000 });
try {
  const auth = new MongoAdminAuthService(client.db(config.database), { cookieSecure: true });
  await auth.initialize();
  const result = await auth.createAdditionalAdmin({ email, displayName, password });
  if (result === 'created') {
    console.log(`Created administrator ${email.toLowerCase()}.`);
  } else {
    console.error(result === 'email_exists'
      ? 'That administrator email already exists.'
      : 'No administrator exists in this database. Check the target database or complete first-time setup.');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Administrator provisioning failed (${error instanceof Error ? error.name : 'unknown error'}).`);
  process.exitCode = 1;
} finally {
  await client.close();
}
