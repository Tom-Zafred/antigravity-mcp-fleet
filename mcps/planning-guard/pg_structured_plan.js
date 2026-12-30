'use strict';

/**
 * planning-guard v7.0.1 - L2 Structured Plan Facade (pg_structured_plan.js)
 * Architecture: Flat 185-File Acyclic DAG (L2: imports ./pg_structured_plan_norm + ./pg_structured_plan_dryrun)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | LF | No BOM | Zero Empty Catch
 */

const {
  normaliseStructuredStepsInput,
  renderStructuredStepsMarkdownView
} = require('./pg_structured_plan_norm');
const { verifyStructuredStepsDryRun } = require('./pg_structured_plan_dryrun');

module.exports = {
  normaliseStructuredStepsInput,
  verifyStructuredStepsDryRun,
  renderStructuredStepsMarkdownView
};
