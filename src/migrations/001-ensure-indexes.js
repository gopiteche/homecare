import mongoose from 'mongoose';
import '../models/index.js';

/** Creates every index the models declare. Never drops an index (unlike syncIndexes). */
export default {
  id: '001-ensure-indexes',
  description: 'Create indexes declared by the models',
  async up() {
    const names = mongoose.modelNames();
    for (const n of names) await mongoose.model(n).createIndexes();
    return { models: names.length };
  },
};
