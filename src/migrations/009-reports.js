/** Phase 6: scheduled reports and their files (files removed 90 days after they are made). */
import { ReportFile, ReportSchedule } from '../models/index.js';

export default {
  id: '009-reports',
  description: 'Scheduled reports and report files',
  async up() {
    for (const model of [ReportSchedule, ReportFile]) await model.createIndexes();
    return { collections: ['reportschedules', 'reportfiles'] };
  },
};
