/**
 * Ordered list of migrations. Never edit or reorder one that has shipped; add a new file.
 * Each `up(connection)` must be safe to run on a database where some of its work already exists.
 */
import m001 from './001-ensure-indexes.js';
import m002 from './002-rules-from-old-settings.js';
import m003 from './003-register-existing-staff-phones.js';
import m004 from './004-platform-validators.js';
import m005 from './005-scheduling.js';
import m006 from './006-fieldwork.js';
import m007 from './007-leave-payroll.js';
import m008 from './008-assist.js';
import m009 from './009-reports.js';
import m010 from './010-privacy.js';

export const MIGRATIONS = [m001, m002, m003, m004, m005, m006, m007, m008, m009, m010];
