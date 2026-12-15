import { createClient } from '@supabase/supabase-js';
import { createOrderContactHandler } from '../server/dashboard-access.mjs';

export default createOrderContactHandler({ createClient });
