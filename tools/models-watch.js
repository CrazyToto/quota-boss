#!/usr/bin/env node
'use strict';
// Dev tool for the weekly models watch.
const { command } = require('../scripts/models-watch');

if (require.main === module) {
  const result = command(process.argv.slice(2));
  process.stdout.write(result.text + '\n');
  process.exitCode = result.code;
}

