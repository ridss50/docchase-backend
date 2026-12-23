const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { assertSafeTestDatabase } = require('./db-guard');
// Tests always use local storage in ./storage-test and a mock email provider, so they can never touch a real R2 bucket
// or send a real email. Emails wait in the outbox until a test delivers them (EMAIL_DELIVERY=worker).
// The database must be the local docchase_test database: checked here, before anything connects (see db-guard.js).
const { connectionString } = assertSafeTestDatabase(process.env);
Object.assign(process.env, { NODE_ENV: 'test', TEST_DATABASE_URL: connectionString, DATABASE_URL: connectionString, EMAIL_PROVIDER: 'mock', EMAIL_DELIVERY: 'worker', RESEND_API_KEY: '', RESEND_WEBHOOK_SECRET: '', CRON_SECRET: '', STORAGE_PROVIDER: 'local', STORAGE_DIR: './storage-test', AUTH_RATE_LIMIT: '100000', ENABLE_DEV_TOOLS: 'true', OCR_ENABLED: 'false', DATABASE_POOL_MAX: '6' });
