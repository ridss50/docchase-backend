const path = require('node:path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
// Tests always use local storage in ./storage-test, so they can never touch a real R2 bucket.
const url = process.env.TEST_DATABASE_URL;
if (!url || !/\/docchase_test$/.test(url)) throw new Error('TEST_DATABASE_URL must point at a database named docchase_test');
Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, STORAGE_PROVIDER: 'local', STORAGE_DIR: './storage-test', AUTH_RATE_LIMIT: '100000', ENABLE_DEV_TOOLS: 'true', OCR_ENABLED: 'false', DATABASE_POOL_MAX: '6' });
