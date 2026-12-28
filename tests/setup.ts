import { DEFAULT_QUIET_HOURS } from '../src/common/utils/quietDefaults';

// Keeps the suite independent of the wall clock. Quiet-hours tests switch this back on.
DEFAULT_QUIET_HOURS.enabled = false;

// Tests are mocked. .env may point at a shared database and dotenv does not override this,
// so an accidental real query fails instead of reaching it.
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
