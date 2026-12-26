/**
 * Edit planner public entry point.
 *
 * Implementation is split into cohesive modules under ./plan/:
 *   - editable.js  editability probing and shared helpers
 *   - render.js    list regions and edit-tree rendering
 *   - callsites.js call-site argument mapping and call-site-only plans
 *   - planner.js   the declaration planner (buildPlan)
 *   - verify.js    post-render verification and signature preview
 */

export {
  isVariadic,
  isPinnedParam,
  describeEditable,
  canDeleteParameter,
  canAddParameter,
} from './plan/editable.js';
export { mapCallArguments, buildCallSitePlan } from './plan/callsites.js';
export {
  buildPlan,
  declarationsHaveSameSignature,
  findLinkedDeclarations,
  adaptedEditedForDeclaration,
} from './plan/planner.js';
export { verifyRendered, previewSignature } from './plan/verify.js';
