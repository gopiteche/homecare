/**
 * Medical kits (Module 7). Stock is never edited: it is the sum of movements.
 *   balance(location, item, batch) = Σ qty moved in − Σ qty moved out
 * Types: IN (supplier → store), ISSUE (store → bag), USE (bag → visit), RETURN (bag → store),
 * DAMAGE (out of a location), ADJUST (count difference, in or out).
 * Money is integer paise.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

const kitItemSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    unit: { type: String, required: true, trim: true, maxlength: 30 }, // piece, pack, ml, pair
    category: { type: String, trim: true, maxlength: 60 },
    billable: { type: Boolean, default: false },
    unitCostPaise: { type: Number, min: 0, default: 0, validate: Number.isInteger },
    reorderLevel: { type: Number, min: 0, default: 0 }, // central store
    bagLevel: { type: Number, min: 0, default: 0 }, // a nurse's bag below this needs a refill
    trackBatches: { type: Boolean, default: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
kitItemSchema.index({ name: 1 }, { unique: true });
export const KitItem = mongoose.model('KitItem', kitItemSchema);

/** E.g. "Dressing kit": the items a visit of these services normally uses. */
const kitTemplateSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    serviceIds: [{ type: Schema.Types.ObjectId, ref: 'CareService' }],
    items: [{ itemId: { type: Schema.Types.ObjectId, ref: 'KitItem', required: true }, qty: { type: Number, min: 0, required: true }, _id: false }],
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
kitTemplateSchema.index({ name: 1 }, { unique: true });
export const KitTemplate = mongoose.model('KitTemplate', kitTemplateSchema);

/** The central store, or one bag for each nurse. */
const stockLocationSchema = new Schema(
  {
    kind: { type: String, enum: ['CENTRAL', 'BAG'], required: true },
    name: { type: String, required: true, maxlength: 120 },
    nurseId: { type: Schema.Types.ObjectId, ref: 'User' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);
stockLocationSchema.index({ nurseId: 1 }, { unique: true, partialFilterExpression: { kind: 'BAG' } });
stockLocationSchema.index({ kind: 1 }, { unique: true, partialFilterExpression: { kind: 'CENTRAL' } });
export const StockLocation = mongoose.model('StockLocation', stockLocationSchema);

export const MOVEMENT_TYPES = ['IN', 'ISSUE', 'USE', 'RETURN', 'DAMAGE', 'ADJUST'];
const stockMovementSchema = new Schema(
  {
    type: { type: String, enum: MOVEMENT_TYPES, required: true },
    itemId: { type: Schema.Types.ObjectId, ref: 'KitItem', required: true },
    batch: { type: String, maxlength: 60 }, // empty = no batch (or stock used beyond what the bag held)
    expiresAt: Date,
    qty: { type: Number, required: true, min: 0.001 },
    fromLocationId: { type: Schema.Types.ObjectId, ref: 'StockLocation' },
    toLocationId: { type: Schema.Types.ObjectId, ref: 'StockLocation' },
    visitId: { type: Schema.Types.ObjectId, ref: 'Visit' },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient' },
    unitCostPaise: { type: Number, min: 0, validate: Number.isInteger },
    reason: { type: String, maxlength: 300 },
    countId: { type: Schema.Types.ObjectId, ref: 'BagCount' },
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false, versionKey: false },
);
stockMovementSchema.index({ fromLocationId: 1, itemId: 1 });
stockMovementSchema.index({ toLocationId: 1, itemId: 1 });
stockMovementSchema.index({ visitId: 1 });
stockMovementSchema.index({ at: -1 });
export const StockMovement = mongoose.model('StockMovement', stockMovementSchema);

/** Monthly bag check: the nurse counts, the office approves, differences become ADJUST movements. */
const bagCountSchema = new Schema(
  {
    locationId: { type: Schema.Types.ObjectId, ref: 'StockLocation', required: true },
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    lines: [{ itemId: { type: Schema.Types.ObjectId, ref: 'KitItem' }, expected: Number, counted: Number, _id: false }],
    note: { type: String, maxlength: 500 },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING', index: true },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decidedAt: Date,
    decisionNote: { type: String, maxlength: 500 },
  },
  { timestamps: true },
);
export const BagCount = mongoose.model('BagCount', bagCountSchema);

/** A nurse asking the office for a refill. */
const kitRequestSchema = new Schema(
  {
    nurseId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    lines: [{ itemId: { type: Schema.Types.ObjectId, ref: 'KitItem' }, qty: Number, _id: false }],
    note: { type: String, maxlength: 500 },
    status: { type: String, enum: ['OPEN', 'DONE', 'CANCELLED'], default: 'OPEN', index: true },
    doneBy: { type: Schema.Types.ObjectId, ref: 'User' },
    doneAt: Date,
  },
  { timestamps: true },
);
export const KitRequest = mongoose.model('KitRequest', kitRequestSchema);
